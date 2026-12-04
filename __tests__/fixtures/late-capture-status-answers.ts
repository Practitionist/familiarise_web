/**
 * The fields of `GET /api/checkout/verify` the success page reads, for a ₹1,500 order whose capture
 * landed after its hold expired. The database tier asserts the route answers exactly these; the page
 * tests render them.
 */
const lateCapture = {
  status: "SUCCEEDED",
  refundReason: "HOLD_EXPIRED",
  amount: 150_000,
  currency: "INR",
} as const;

export const LATE_CAPTURE_ANSWERS = {
  /** The expiry sweep closed the order; the capture has not reached the row yet. */
  expiredNotCaptured: {
    error: "Payment not completed",
    status: "EXPIRED",
    message: "Payment session expired. Please start a new checkout.",
  },
  /** The capture landed on the booking's order; no refund made yet. */
  onBookingRefundPending: {
    ...lateCapture,
    appointmentType: "CONSULTATION",
    bookingState: "CANCELLED",
    moneyState: "REFUND_PENDING",
  },
  /** The capture landed on a replaced-order tombstone, which names no booking. */
  onTombstoneRefundPending: {
    ...lateCapture,
    appointmentType: "UNKNOWN",
    moneyState: "REFUND_PENDING",
  },
  /** The gateway settled the refund. */
  onBookingRefunded: {
    ...lateCapture,
    appointmentType: "CONSULTATION",
    bookingState: "CANCELLED",
    moneyState: "REFUNDED",
  },
};
