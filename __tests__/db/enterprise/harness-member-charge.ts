/** A member's charge on a carved seat, failed or paid by the gateway's own handlers, and what the books say of it. */
import {
  handleOverageMemberFailure,
  handleOverageMemberSuccess,
} from "../../../lib/payments/webhooks/overage-handlers";
import prisma from "../../../lib/prisma";
import { BASE, type CarvedSeat } from "../booking/harness-overage";

const currentOrder = async (seat: CarvedSeat) =>
  (
    await prisma.payment.findUniqueOrThrow({
      where: { id: seat.sideId },
      select: { paymentIntent: true },
    })
  ).paymentIntent;

/** The gateway says the current order failed. */
export const fail = async (seat: CarvedSeat) =>
  handleOverageMemberFailure(await currentOrder(seat));

/** The member pays the current order, once however often it is told. */
export const pay = async (seat: CarvedSeat) =>
  handleOverageMemberSuccess(
    await currentOrder(seat),
    BASE,
    `pay_${seat.sideId.replaceAll("-", "").slice(-14)}`,
  );

/** The books of this booking and its member's charge; `org` is what the organisation still bears. */
export async function booksOf(seat: CarvedSeat) {
  const payments = await prisma.payment.findMany({
    where: { OR: [{ id: seat.parentId }, { parentPaymentId: seat.parentId }] },
    select: { id: true },
  });
  const entries = await prisma.ledgerEntry.findMany({
    where: { transaction: { paymentId: { in: payments.map((p) => p.id) } } },
    select: {
      direction: true,
      amountPaise: true,
      account: { select: { kind: true } },
    },
  });
  const net = { org: 0, discount: 0, fee: 0 };
  for (const e of entries) {
    const signed = Number(e.amountPaise) * (e.direction === "DEBIT" ? 1 : -1);
    if (e.account.kind === "WALLET" || e.account.kind === "ORG_RECEIVABLE")
      net.org += signed;
    if (e.account.kind === "DISCOUNT") net.discount += signed;
    if (e.account.kind === "PLATFORM_FEE") net.fee += signed;
  }
  return net;
}
