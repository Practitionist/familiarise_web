/**
 * A class seat paid in referral credit cannot be refunded one session, so a
 * person returns that session's credit from one item per session number,
 * whichever door asks and whichever occurrence carried the number.
 */
import { recordPartialCreditTx } from "@/lib/payments/operations/partial-credit";
import type { Tx } from "@/lib/prisma";
import { seatLedger } from "./class-series";

/** Whether the seat's credit for one session number is already queued, read under any of its `carrierIds`. */
export async function creditSessionQueued(
  db: Pick<Tx, "systemEvent">,
  paymentId: string,
  carrierIds: readonly string[],
): Promise<boolean> {
  const seen = await db.systemEvent.findFirst({
    where: {
      correlationId: `partial-credit:${paymentId}`,
      OR: carrierIds.map((id) => ({
        context: { path: ["occurrenceId"], equals: id },
      })),
    },
    select: { id: true },
  });
  return seen !== null;
}

/** Queues that item once. */
export async function queueCreditSessionTx(
  tx: Tx,
  args: {
    appointmentId: string;
    occurrenceId: string;
    ordinal: number;
    payment: { id: string; amountPaise: number };
    seat: { joinedAt: Date; sessionsSold: number[] };
    cause: string;
  },
): Promise<void> {
  const { appointmentId, payment, seat } = args;
  const carriers = await tx.appointmentOccurrence.findMany({
    where: { appointmentId, ordinal: args.ordinal },
    select: { id: true },
  });
  const ids = carriers.map((c) => c.id);
  if (await creditSessionQueued(tx, payment.id, ids)) return;
  const ledger = await seatLedger(
    tx,
    {
      appointmentId,
      createdAt: seat.joinedAt,
      sessionsSold: seat.sessionsSold,
    },
    payment.amountPaise,
  );
  await recordPartialCreditTx(tx, {
    paymentId: payment.id,
    appointmentId,
    delivered: ledger.deliveredHeld,
    cause: args.cause,
    occurrenceId: args.occurrenceId,
  });
}
