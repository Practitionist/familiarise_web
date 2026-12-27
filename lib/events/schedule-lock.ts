/**
 * "People hold seats on this offering, so its times are
 * frozen here; the booking page moves them".
 *
 * A typed error rather than an early `NextResponse` because the guard now runs
 * INSIDE the scheduling transaction: read before it, a checkout's seat could
 * land in between and the booking's time moved under it anyway.
 */
export class ScheduleLockedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ScheduleLockedError";
  }
}

export const WEBINAR_TIME_LOCKED_MESSAGE =
  "People have booked this webinar, so its time can't change here. Use Move on the booking page: everyone is told and may leave with a full refund.";

export const CLASS_SCHEDULE_LOCKED_MESSAGE =
  "People have booked this class, so its dates can't change here. Use Move on the booking page: everyone is told and may leave with a full refund.";

/** #1846 SM-B8 — a held, parked or voided session keeps the time it had. */
export const SESSION_ALREADY_HELD_MESSAGE =
  "This session has already taken place, so its time can't be changed.";
