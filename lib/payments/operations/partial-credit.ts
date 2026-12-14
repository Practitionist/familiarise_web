import type { Tx } from "@/lib/prisma";
import { recordSystemEvent } from "@/lib/enterprise/system-events";

/** The one operator item for a credit seat a person returns in part, written in the caller's commit. */
export async function recordPartialCreditTx(
  tx: Tx,
  context: {
    paymentId: string;
    appointmentId: string;
    delivered: number;
    cause: string;
    /** An operator already returned part of the credit. */
    partlyReturned?: true;
    /** The missed session the settle sweep queued it for. */
    occurrenceId?: string;
  },
): Promise<void> {
  await recordSystemEvent({
    db: tx,
    strict: true,
    category: "BOOKING",
    severity: "WARN",
    message: `Credit seat ${context.paymentId} needs a partial credit return`,
    context,
    correlationId: `partial-credit:${context.paymentId}`,
  });
}
