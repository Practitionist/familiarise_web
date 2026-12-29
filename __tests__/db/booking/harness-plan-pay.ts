/** A one-to-one plan whose sessions were held and paid for, the goodwill staff gave on it, and the refund a lost session of it is owed. Import `harness-payout-mock-setup` first. */
import { randomUUID } from "node:crypto";
import prisma from "../../../lib/prisma";
import { postLedgerTxn } from "../../../lib/payments/ledger/post";
import { refundBookingPayment } from "../../../lib/payments/operations/booking-refund";
import { HOUR_MS } from "./harness";
import { sweepOwed } from "./harness-ban";
import { declareOver } from "./harness-incident";
import { seedHalfHeldPlan } from "./harness-outage-plan";
import { SHARE, UNIT } from "./harness-pay-by-fault";

const DAY_MS = 24 * HOUR_MS;

/**
 * Two sessions held on an ended ₹3,000 plan, the expert's two ₹1,200 weeks READY, or in one payout that is at the bank
 * (`PROCESSING`) or paid (`COMPLETED`).
 */
export async function heldPlan(pay: "READY" | "PROCESSING" | "COMPLETED") {
  const plan = await seedHalfHeldPlan(new Date(Date.now() - HOUR_MS));
  const price = 2 * UNIT;
  await prisma.mentorship.update({
    where: { id: plan.mentorshipId },
    data: { sessionsTotal: 2 },
  });
  await prisma.payment.update({
    where: { id: plan.paymentId },
    data: {
      amountPaise: BigInt(price),
      originalAmountPaise: BigInt(price),
      legs: {
        deleteMany: {},
        create: [{ source: "CARD", amountPaise: BigInt(price) }],
      },
    },
  });
  const sentAt = new Date(Date.now() - DAY_MS);
  const { expertProfileId } = plan.host;
  const payout = await prisma.expertPayout.create({
    data: {
      expertProfileId,
      provider: "RAZORPAY",
      providerPayoutId: `pout_dbtier_${randomUUID()}`,
      amountPaise: BigInt(2 * SHARE),
      netAmountPaise: BigInt(2 * SHARE),
      status: pay === "READY" ? "CANCELLED" : pay,
      method: "BANK_TRANSFER",
      idempotencyKey: `payout_dbtier_${randomUUID()}`,
      sendStartedAt: sentAt,
      ...(pay === "COMPLETED" ? { processedAt: sentAt } : {}),
    },
  });
  const status = { READY: "READY", PROCESSING: "BATCHED", COMPLETED: "PAID" };
  await prisma.expertEarnings.createMany({
    data: [0, 1].map((cycleOrdinal) => ({
      expertProfileId,
      paymentId: plan.paymentId,
      grossAmountPaise: BigInt(UNIT),
      platformFeePaise: BigInt(UNIT - SHARE),
      expertSharePaise: BigInt(SHARE),
      cycleOrdinal,
      status: status[pay] as "READY" | "BATCHED" | "PAID",
      holdUntilAt: new Date(Date.now() - 2 * DAY_MS),
      payoutId: pay === "READY" ? null : payout.id,
      paidAt: pay === "COMPLETED" ? sentAt : null,
    })),
  });
  const payable = { kind: "EXPERT_PAYABLE" as const, expertProfileId };
  await postLedgerTxn(prisma, {
    idempotencyKey: `booking:${plan.paymentId}`,
    kind: "BOOKING",
    paymentId: plan.paymentId,
    postings: [
      {
        account: { kind: "GATEWAY_CLEARING" },
        direction: "DEBIT",
        amountPaise: price,
      },
      { account: payable, direction: "CREDIT", amountPaise: 2 * SHARE },
      {
        account: { kind: "PLATFORM_FEE" },
        direction: "CREDIT",
        amountPaise: price - 2 * SHARE,
      },
    ],
  });
  if (pay === "COMPLETED") {
    await postLedgerTxn(prisma, {
      idempotencyKey: `payout:${payout.id}`,
      kind: "PAYOUT",
      payoutId: payout.id,
      postings: [
        { account: payable, direction: "DEBIT", amountPaise: 2 * SHARE },
        {
          account: { kind: "CASH" },
          direction: "CREDIT",
          amountPaise: 2 * SHARE,
        },
      ],
    });
  }
  return {
    ...plan,
    payout,
    providerPayoutId: payout.providerPayoutId as string,
    seat: { paymentId: plan.paymentId },
  };
}
export type HeldPlan = Awaited<ReturnType<typeof heldPlan>>;

/** Staff refund the learner on top of what is owed. */
export const goodwill = (p: HeldPlan, amountPaise: number) =>
  refundBookingPayment({
    paymentId: p.paymentId,
    amountPaise,
    reason: "ops refund: sorry",
    dedupeKey: `ops:${randomUUID()}`,
    initiatedByUserId: p.host.userId,
    keepSeatIfPartial: true,
    settlesOwedByHand: true,
    purpose: "GOODWILL",
  });

/** A platform incident voids the plan's first session, and the refund it is owed is sent. */
export async function outageVoids(p: HeldPlan) {
  await declareOver(p.hit, p.host.userId);
  await sweepOwed(p.paymentId);
}

/** The sale's balance on every account, debits positive. */
export async function saleBalances(paymentId: string) {
  const entries = await prisma.ledgerEntry.findMany({
    where: { transaction: { paymentId } },
    select: {
      direction: true,
      amountPaise: true,
      account: { select: { kind: true } },
    },
  });
  const by: Record<string, number> = {};
  for (const e of entries) {
    by[e.account.kind] =
      (by[e.account.kind] ?? 0) +
      (e.direction === "DEBIT" ? 1 : -1) * Number(e.amountPaise);
  }
  return by;
}

/** How many times goodwill covered part of what the sale owed. */
export const coversOf = (paymentId: string) =>
  prisma.ledgerTransaction.count({
    where: { paymentId, idempotencyKey: { startsWith: "goodwill-covered:" } },
  });
