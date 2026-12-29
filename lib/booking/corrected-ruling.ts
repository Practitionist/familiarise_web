/** A lost session ruled again: the pay of its booking follows the ruling, and the shares that still wait are dated again. */
import type { Tx } from "@/lib/prisma";
import { followCorrectedFault } from "@/lib/payments/operations/corrected-fault";
import { dateClassSeatPay } from "@/lib/payments/payouts/class-seat-pay";
import { redateTranchesAfterVoid } from "./mentorship-cycle";

/**
 * Run after the ruling is written, in its transaction. The caller holds the booking's tranche lock (a plan or a class)
 * and its payments, in that order.
 */
export async function followSessionRuling(
  tx: Tx,
  appointmentId: string,
  now: Date,
): Promise<void> {
  const booking = await tx.appointment.findUniqueOrThrow({
    where: { id: appointmentId },
    select: {
      classId: true,
      mentorship: { select: { status: true } },
      payments: {
        where: { paymentStatus: "SUCCEEDED", deletedAt: null },
        select: { id: true },
      },
    },
  });
  const moved = await followCorrectedFault(
    tx,
    booking.payments.map((p) => p.id),
  );
  if (!moved) return;
  if (booking.classId) {
    await dateClassSeatPay(tx, { appointmentId, now });
  } else if (booking.mentorship?.status === "APPROVED") {
    await redateTranchesAfterVoid(tx, { appointmentId, now });
  }
}
