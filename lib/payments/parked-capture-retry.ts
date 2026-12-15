/**
 * What a console click on a parked capture does next, decided from database rows alone: the refund door decides
 * with it inside its transaction, and the Backlog shows it without asking the gateway.
 */

/** A reservation older than this has no gateway call still answering it, so a click may send it again. */
export const PARKED_CLAIM_STALE_MS = 5 * 60_000;

export type ConsoleRefundStep =
  /** Every unit captured went back; a click answers the stored state. */
  | "refunded"
  /** Nothing is reserved or pending: a click reserves a new attempt. */
  | "first_attempt"
  /** A reservation the gateway has not answered for longer than any call can take: a click sends it again unchanged. */
  | "resend_attempt"
  /** A reservation still within its window, or a refund the database holds as pending at the gateway: a click is refused. */
  | "waiting";

/**
 * The step for a capture's row. "Pending at the gateway" means a ParkedCaptureRefund row in PENDING; a refund the
 * gateway made but no route has recorded yet is not counted here, and the door reads the gateway before it acts.
 */
export function consoleRefundStep(
  capture: {
    status: "OPEN" | "REFUND_PENDING" | "REFUNDED";
    claimedAt: Date | null;
  },
  pendingRefunds: number,
  now: Date,
): ConsoleRefundStep {
  if (capture.status === "REFUNDED") return "refunded";
  if (pendingRefunds > 0) return "waiting";
  if (capture.status === "OPEN") return "first_attempt";
  if (
    capture.claimedAt !== null &&
    now.getTime() - capture.claimedAt.getTime() > PARKED_CLAIM_STALE_MS
  ) {
    return "resend_attempt";
  }
  return "waiting";
}
