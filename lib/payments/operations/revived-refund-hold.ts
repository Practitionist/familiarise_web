/** The hold a refund with no recorded purpose raises when it becomes live after a door released its seat. */
import { RefundStatus } from "@prisma/client";

import type { Tx } from "@/lib/prisma";
import {
  deliveredOccurrenceIds,
  refundPaidForPaise,
  seatSessionsByAppointment,
} from "@/lib/booking/class-series";
import { seatReleasedAt } from "@/lib/booking/seat-history";
import { CLEARED_MARKER } from "./owed-refund-failure";
import {
  isSeatReleaseStamp,
  namesSeatRelease,
  purposeRecorded,
} from "./refund-purpose";
import {
  LIVE_REFUND_STATUSES,
  PAYMENT_MONEY_SELECT,
  paymentMoney,
  recordSeatShareRowsTx,
} from "./seat-share-row";

/**
 * A refund that records no purpose and was failed when a door released its
 * seat has become live again: the door sized the seat without it. When a
 * seat-release door refunded or stamped the payment after the refund failed,
 * the payment's seat row asks a person to size the rest, and a stamp not yet
 * sent is cleared by CAS on its key and amount so nothing more goes
 * automatically. Call it in the Serializable transaction that moves the refund
 * out of FAILED: a marker drive in flight either commits first and is read here
 * as sent, or is retried onto the cleared marker and settles nothing.
 */
export async function holdReleaseForRevivedRefundTx(
  tx: Tx,
  refundRowId: string,
): Promise<void> {
  const refund = await tx.refund.findUnique({
    where: { id: refundRowId },
    select: {
      paymentId: true,
      dedupeKey: true,
      amountPaise: true,
      metadata: true,
      status: true,
      createdAt: true,
      failedAt: true,
    },
  });
  if (!refund || !LIVE_REFUND_STATUSES.has(refund.status)) return;
  if (purposeRecorded(refund)) return;
  const failedSince = refund.failedAt ?? refund.createdAt;
  const payment = await tx.payment.findUnique({
    where: { id: refund.paymentId },
    relationLoadStrategy: "join",
    select: {
      userId: true,
      appointmentId: true,
      refundOwedKey: true,
      refundOwedPaise: true,
      refundOwedAt: true,
      appointment: { select: { classId: true, webinarId: true } },
      ...PAYMENT_MONEY_SELECT,
    },
  });
  if (!payment?.appointment) return;
  if (!payment.appointment.classId && !payment.appointment.webinarId) return;
  const money = paymentMoney(payment);
  const releaseSent = payment.refunds.filter(
    (r) => r.id !== refundRowId && r.createdAt > failedSince,
  );
  const sentPaise = releaseSent.reduce(
    (sum, r) => sum + refundPaidForPaise(r, refund.paymentId, namesSeatRelease),
    0,
  );
  const stampKey = payment.refundOwedKey;
  const stampUnsent =
    stampKey !== null &&
    isSeatReleaseStamp(stampKey, refundRowId) &&
    payment.refundOwedAt !== null &&
    payment.refundOwedAt > failedSince &&
    !payment.refunds.some((r) => r.dedupeKey === stampKey);
  if (sentPaise <= 0 && !stampUnsent) return;
  const stampedPaise =
    payment.refundOwedPaise === null ? null : Number(payment.refundOwedPaise);
  const held = stampUnsent
    ? (
        await tx.payment.updateMany({
          where: {
            id: refund.paymentId,
            refundOwedKey: stampKey,
            refundOwedPaise: stampedPaise,
          },
          data: CLEARED_MARKER,
        })
      ).count === 1
    : false;
  if (!held && sentPaise <= 0) return;
  const releaseKey = held
    ? stampKey
    : releaseSent.find(
        (r) => refundPaidForPaise(r, refund.paymentId, namesSeatRelease) > 0,
      )?.dedupeKey;
  await recordSeatShareRowsTx(tx, [
    {
      row: {
        paymentId: refund.paymentId,
        appointmentId: payment.appointmentId,
        cause: releaseKey?.split(":")[0] ?? "a seat release",
        bankFigurePaise: money.bankFigurePaise,
        balancePaise: money.balancePaise,
        late: {
          refundId: refundRowId,
          refundPaise: Number(refund.amountPaise),
          live:
            refund.status === RefundStatus.SUCCEEDED ? "processed" : "pending",
          at: new Date().toISOString(),
          failedSince: failedSince.toISOString(),
          heldPaise: held ? (stampedPaise ?? money.balancePaise) : 0,
        },
        returnedPaise: 0,
        deliveredOccurrenceIds: await deliveredBeforeRelease(tx, {
          id: refund.paymentId,
          userId: payment.userId,
          appointmentId: payment.appointmentId,
        }),
      },
      refunds: money.refunds,
    },
  ]);
}

/** The class sessions the payment's seat had been delivered when it was released. */
async function deliveredBeforeRelease(
  tx: Tx,
  payment: { id: string; userId: string; appointmentId: string | null },
): Promise<string[]> {
  const { appointmentId } = payment;
  if (!appointmentId) return [];
  const seat = await tx.appointmentParticipant.findFirst({
    where: {
      appointmentId,
      OR: [
        { paymentId: payment.id },
        { paymentId: null, userId: payment.userId },
      ],
    },
    select: { id: true, sessionsSold: true },
  });
  if (!seat) return [];
  const releasedAt = (await seatReleasedAt(tx, [seat.id])).get(seat.id);
  const sessions = await seatSessionsByAppointment(tx, [appointmentId]);
  return releasedAt
    ? deliveredOccurrenceIds(
        sessions.get(appointmentId)?.occurrences ?? [],
        seat.sessionsSold,
        releasedAt,
      )
    : [];
}
