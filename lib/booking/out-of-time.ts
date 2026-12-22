import {
  lockWaitUntil,
  ranOutOfTime,
  type RequestDeadline,
} from "@/lib/api/request-budget";
import { Refusal } from "@/lib/errors/refusal";
import { reportSentryError } from "@/lib/observability/report";

/** A lifecycle door that answers out of time with the busy refusal; it names the door's Sentry issue. */
export type LifecycleDoor = "cancel" | "reschedule";

/**
 * A lifecycle door (cancel, reschedule) whose write ran out of its request
 * budget and did not commit: the appointment's busy answer, with nothing changed.
 */
export class BookingOutOfTimeError extends Refusal {
  constructor(cause: unknown) {
    super({
      code: "APPOINTMENT_BUSY",
      httpStatus: 423,
      userMessage:
        "We couldn't finish this in time, so nothing was changed. Please try again in a moment.",
      devMessage: cause instanceof Error ? cause.message : String(cause),
    });
    this.name = "BookingOutOfTimeError";
  }
}

/**
 * `error` as the door's busy refusal when it means the write ran out of time
 * uncommitted, reported once as a warning under the door's fingerprint; otherwise `error`.
 */
export function asOutOfTime(error: unknown, door: LifecycleDoor): unknown {
  if (!ranOutOfTime(error)) return error;
  reportSentryError(error, {
    subsystem: "appointments",
    op: door,
    level: "warning",
    fingerprint: [door, "OUT_OF_TIME"],
  });
  return new BookingOutOfTimeError(error);
}

/** When the door's lock wait must end (ms epoch), or its busy refusal once the write could no longer start after it. */
export function lockWaitUntilOrRefuse(
  deadline: RequestDeadline,
  stage: string,
  door: LifecycleDoor,
): number {
  try {
    return lockWaitUntil(deadline, stage);
  } catch (error) {
    throw asOutOfTime(error, door);
  }
}
