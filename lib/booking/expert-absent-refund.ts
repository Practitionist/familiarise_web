/**
 * The refund an operator's expert-absent ruling owes for one session, on a
 * consultation or on a plan that closed counting the session as held: its key
 * names the session and the payment, so no other door's refund collides with it.
 */

/** Neither the whole-booking claim's key nor the day-14 sweep's per-session `occ:` key, nor the plan-end key. */
export const expertAbsentRefundKey = (
  occurrenceId: string,
  paymentId: string,
) => `expert-absent:${occurrenceId}:pay:${paymentId}`;

export const EXPERT_ABSENT_REFUND_REASON =
  "expert absent, decided by an operator";
