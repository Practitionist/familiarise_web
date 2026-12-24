/** The shell the host's moves and extra sessions of a sold booking share: who may act, and how a refusal is answered. */
import { NextResponse } from "next/server";

import { requireApiAuth, resolveEventHostActor } from "@/lib/auth-helpers";
import { ExpertScheduleConflictError } from "@/lib/collaborators/availability";
import { reportSentryError } from "@/lib/observability/report";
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

/** The plan's host (expert or host-org operator) of the class behind this appointment, or a response. */
export async function hostedClassOrRefusal(appointmentId: string) {
  const auth = await requireApiAuth({ expectUser: true });
  if (auth.error) return { refusal: auth.error } as const;
  const hosted = await readHostedClass(appointmentId);
  if (!hosted.found) {
    return {
      refusal: NextResponse.json({ error: "Class not found" }, { status: 404 }),
    } as const;
  }
  const refusal = await hostRefusal(auth.session, "class", hosted.cls.id);
  return refusal
    ? ({ refusal } as const)
    : ({ session: auth.session, hosted } as const);
}

/** The same host, for the free extra sessions of a class or a mentorship. */
export async function extraParentOrRefusal(appointmentId: string) {
  const auth = await requireApiAuth({ expectUser: true });
  if (auth.error) return { refusal: auth.error } as const;
  const parent = await readExtraParent(appointmentId);
  if (!parent) {
    return {
      refusal: NextResponse.json(
        { error: "Booking not found" },
        { status: 404 },
      ),
    } as const;
  }
  const refusal = await hostRefusal(auth.session, parent.kind, parent.eventId);
  return refusal
    ? ({ refusal } as const)
    : ({ session: auth.session, parent } as const);
}

/** Null when the caller is the plan's expert or an operator of its host organisation; a co-host is not. */
async function hostRefusal(
  session: Parameters<typeof resolveEventHostActor>[0],
  kind: "class" | "mentorship",
  eventId: string,
) {
  const host = await resolveEventHostActor(session, kind, eventId);
  if (host === "expert" || host === "host-org") return null;
  return NextResponse.json(
    { error: `Only the ${kind} host can change its sessions` },
    { status: 403 },
  );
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
