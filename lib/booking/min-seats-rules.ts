/** When a host is asked about a webinar or class that sold too few seats, and when it is settled. Client-safe. */

const HOUR_MS = 3_600_000;

/** The host is asked this long before the first session. */
export const MIN_SEATS_ASK_HOURS = 96;
/** With no answer and still too few seats, the event is cancelled this long before it. */
export const MIN_SEATS_DECIDE_HOURS = 72;
/** A host always has at least this long to answer; an event published or moved later than that simply runs. */
export const MIN_SEATS_ANSWER_HOURS = 12;

/** Shown to buyers and kept on the refund: why the event did not run. */
export const TOO_FEW_SEATS_REASON = "Too few people joined";

export type MinSeatsStep = "WAIT" | "CONFIRM" | "ASK" | "CANCEL";

/**
 * What one event is due now. Enough seats, or no time left to ask, confirms it
 * to run; from then on a falling number changes nothing.
 */
export function minSeatsStep(event: {
  minSeats: number;
  paidSeats: number;
  firstStart: Date;
  askedFor: Date | null;
  now: Date;
}): MinSeatsStep {
  const hoursLeft =
    (event.firstStart.getTime() - event.now.getTime()) / HOUR_MS;
  if (hoursLeft > MIN_SEATS_ASK_HOURS) return "WAIT";
  if (event.paidSeats >= event.minSeats) return "CONFIRM";
  const asked = event.askedFor?.getTime() === event.firstStart.getTime();
  if (asked) return hoursLeft <= MIN_SEATS_DECIDE_HOURS ? "CANCEL" : "WAIT";
  return hoursLeft >= MIN_SEATS_DECIDE_HOURS + MIN_SEATS_ANSWER_HOURS
    ? "ASK"
    : "CONFIRM";
}

/** The last moment the host may answer for an event that starts then. */
export function minSeatsAnswerBy(firstStart: Date): Date {
  return new Date(firstStart.getTime() - MIN_SEATS_DECIDE_HOURS * HOUR_MS);
}
