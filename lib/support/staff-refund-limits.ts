/** The STAFF bounded-refund limits, client-safe so dialogs can quote them. */
export const STAFF_REFUND_PER_PAYMENT_PAISE = 500_000;
export const STAFF_REFUND_ROLLING_PAISE = 3_000_000;

/** A decision on one session, whose refund is sent at once or by a later job. One session is refunded once, so all its rows count as one refund. */
export const SESSION_REFUND_ACTIONS = [
  "session.set-outcome",
  "session.confirm-outcome",
  "class.cancel-session",
] as const;

/** An organiser's removal of an attendee, taken by staff. */
export const SEAT_REMOVAL_ACTION = "appointment.seat.remove";

/** Lets a member off an extra charge they have not paid: money we give up, so it counts as a refund does. */
export const WAIVE_CHARGE_ACTION = "support.charge.waive";

/** The audit-log actions that send a refund, or give up a charge, every time their row holds an amount. */
export const DIRECT_REFUND_ACTIONS = [
  "support.refund.review",
  WAIVE_CHARGE_ACTION,
  "appointment.cancel.platform",
  SEAT_REMOVAL_ACTION,
] as const;

/** Every audit-log action whose rows count toward the staff rolling limit. */
export const BOUNDED_REFUND_ACTIONS = [
  ...DIRECT_REFUND_ACTIONS,
  ...SESSION_REFUND_ACTIONS,
] as const;
