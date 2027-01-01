/** The shell the host's moves and extra sessions of a sold booking share: who may act, and how a refusal is answered. */
import { NextResponse } from "next/server";

import { requireApiAuth, resolveEventHostActor } from "@/lib/auth-helpers";
import { ExpertScheduleConflictError } from "@/lib/collaborators/availability";
import { isRefusal } from "@/lib/errors/refusal";
import { recordRefundNeedsSupport } from "@/lib/payments/operations/refund-owed";
import { reportSentryError } from "@/lib/observability/report";
import prisma from "@/lib/prisma";
import { applyRateLimit, eventMutationLimiter } from "@/lib/rate-limit";
import {
  AppointmentBusyError,
  BookingLockUnavailableError,
  EventCheckoutBusyError,
  EventCheckoutLockUnavailableError,
} from "@/utils/appointmentlock";
import { BookingRuleError } from "./booking-rule-error";
import { bookingRuleResponse } from "./booking-rule-response";
import { readHostedClass } from "./class-sessions";
import { readExtraParent } from "./extra-session-parent";
import { knowsBooking } from "./knows-booking";

/** The plan's host (expert or host-org operator) of the class behind this appointment, or a response. */
export async function hostedClassOrRefusal(appointmentId: string) {
  const auth = await requireApiAuth({ expectUser: true });
  if (auth.error) return { refusal: auth.error } as const;
  const hosted = await readHostedClass(appointmentId);
  const notFound = NextResponse.json(
    { error: "Class not found" },
    { status: 404 },
  );
  if (!hosted.found) return { refusal: notFound } as const;
  const gate = await hostRefusal(
    auth.session,
    "class",
    hosted.cls.id,
    appointmentId,
    notFound,
  );
  if (gate.refusal) return { refusal: gate.refusal } as const;
  return { session: auth.session, hosted, host: gate.host } as const;
}

/** The same host, for the free extra sessions of a class or a mentorship. */
export async function extraParentOrRefusal(appointmentId: string) {
  const auth = await requireApiAuth({ expectUser: true });
  if (auth.error) return { refusal: auth.error } as const;
  const parent = await readExtraParent(appointmentId);
  const notFound = NextResponse.json(
    { error: "Booking not found" },
    { status: 404 },
  );
  if (!parent) return { refusal: notFound } as const;
  const gate = await hostRefusal(
    auth.session,
    parent.kind,
    parent.eventId,
    appointmentId,
    notFound,
  );
  if (gate.refusal) return { refusal: gate.refusal } as const;
  return { session: auth.session, parent } as const;
}

/**
 * The plan's expert or an operator of its host organisation, else the refusal; a co-host is neither. Someone with no tie
 * to the booking gets the unknown id's answer.
 */
async function hostRefusal(
  session: Parameters<typeof resolveEventHostActor>[0],
  kind: "class" | "mentorship",
  eventId: string,
  appointmentId: string,
  notFound: NextResponse,
) {
  const host = await resolveEventHostActor(session, kind, eventId);
  if (host === "expert" || host === "host-org") return { host } as const;
  if (!host && !(await knowsBooking(prisma, session.user.id, appointmentId))) {
    return { refusal: notFound } as const;
  }
  return {
    refusal: NextResponse.json(
      { error: `Only the ${kind} host can change its sessions` },
      { status: 403 },
    ),
  } as const;
}

/** Runs a host's change under the mutation limit, with every known refusal as its typed answer. */
export async function answerClassMove(
  opts: {
    appointmentId: string;
    userId: string;
    op: string;
    /** What an unexpected failure is answered with. */
    failed?: string;
  },
  move: () => Promise<NextResponse>,
): Promise<NextResponse> {
  const limited = await applyRateLimit(eventMutationLimiter, opts.userId);
  if (limited) return limited;
  try {
    return await move();
  } catch (error) {
    if (error instanceof BookingRuleError) return bookingRuleResponse(error);
    // A seat whose payment still owes another refund refuses the whole change.
    if (isRefusal(error)) {
      await recordRefundNeedsSupport(error);
      return NextResponse.json(
        { error: error.userMessage, code: error.code },
        { status: error.httpStatus },
      );
    }
    if (
      error instanceof AppointmentBusyError ||
      error instanceof BookingLockUnavailableError ||
      error instanceof EventCheckoutBusyError ||
      error instanceof EventCheckoutLockUnavailableError
    ) {
      return NextResponse.json(
        { error: error.message, code: error.code },
        { status: error.httpStatus },
      );
    }
    if (error instanceof ExpertScheduleConflictError) {
      return NextResponse.json(
        { error: error.message, code: "SCHEDULE_CONFLICT" },
        { status: 409 },
      );
    }
    reportSentryError(error, {
      subsystem: "bookings",
      op: opts.op,
      extra: { appointmentId: opts.appointmentId },
    });
    return NextResponse.json(
      {
        error: opts.failed ?? "Couldn't move the class. Try again in a moment.",
      },
      { status: 500 },
    );
  }
}
