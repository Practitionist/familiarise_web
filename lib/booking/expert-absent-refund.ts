/**
 * The refund an operator's expert-absent ruling owes for one session, on a
 * consultation or on a plan that closed counting the session as held, the one
 * a cancelled plan owes for a session its verdict found not held, and the
 * one a person sends for a session a cancelled class's expert missed: its key
 * names the session and the payment, so no other door's refund collides with it.
 */

/** Neither the whole-booking claim's key nor the day-14 sweep's per-session `occ:` key, nor the plan-end key. */
export const expertAbsentRefundKey = (
  occurrenceId: string,
  paymentId: string,
) => `expert-absent:${occurrenceId}:pay:${paymentId}`;

/** The session such a key names, or null for any other key. */
export const expertAbsentSessionOf = (key: string | null): string | null =>
  /^expert-absent:([^:]+):pay:/.exec(key ?? "")?.[1] ?? null;

export const EXPERT_ABSENT_REFUND_REASON =
  "expert absent, decided by an operator";

export const CANCELLED_PLAN_VOID_REASON =
  "a session of a cancelled plan that its result says was not held";
