/** The STAFF bounded-refund limits, client-safe so dialogs can quote them. */
export const STAFF_REFUND_PER_PAYMENT_PAISE = 500_000;
export const STAFF_REFUND_ROLLING_PAISE = 5_000_000;

/** The audit-log actions that send a bounded refund; their rows count toward the staff rolling limit. */
export const BOUNDED_REFUND_ACTIONS = [
  "support.refund.review",
  "appointment.cancel.platform",
] as const;
