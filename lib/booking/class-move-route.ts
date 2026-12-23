/** The shell the host's moves and extra sessions of a sold class share: who may move, and how a refusal is answered. */
import { NextResponse } from "next/server";

import { requireApiAuth, resolveEventHostActor } from "@/lib/auth-helpers";
import { ConsultantScheduleConflictError } from "@/lib/collaborators/availability";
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
  const host = await resolveEventHostActor(
    auth.session,
    "class",
    hosted.cls.id,
  );
  if (host !== "consultant" && host !== "host-org") {
    return {
      refusal: NextResponse.json(
        { error: "Only the class host can change its sessions" },
        { status: 403 },
      ),
    } as const;
  }
  return { session: auth.session, hosted } as const;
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
    if (error instanceof ConsultantScheduleConflictError) {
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
