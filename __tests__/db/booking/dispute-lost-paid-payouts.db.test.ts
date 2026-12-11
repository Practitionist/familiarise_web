/**
 * A lost dispute on shares already paid out, on real Postgres: one ₹7,500 plan
 * payment whose three earnings (₹3,000, ₹2,000 and ₹1,000) left in two payouts,
 * the first two together. The loss books one receivable per payout, ₹5,000 and
 * ₹1,000, and the same verdict delivered again posts nothing more. Neither
 * payout withheld tax, so the cash each one paid is the share itself.
 */
import "./harness-discovery";
import { randomUUID } from "node:crypto";
import type { Prisma } from "@prisma/client";
import prisma from "../../../lib/prisma";
import {
  futureAt,
  HOUR_MS,
  seedConsultee,
  seedHost,
  seedOneToOne,
} from "./harness";
import {
  handleDisputeCreated,
  handleDisputeUpdated,
} from "../../../app/api/webhooks/utils";
import { postLedgerTxn } from "../../../lib/payments/ledger/post";

const PLAN_PRICE_PAISE = 750_000;

/** The plan's three earnings: the platform keeps a fifth of each. */
const EARNINGS = [
  { grossPaise: 375_000, feePaise: 75_000, sharePaise: 300_000 },
  { grossPaise: 250_000, feePaise: 50_000, sharePaise: 200_000 },
  { grossPaise: 125_000, feePaise: 25_000, sharePaise: 100_000 },
];

/** A payout of `amountPaise` the bank completed with no tax withheld, and its ledger journal. */
async function seedCompletedPayout(
  consultantProfileId: string,
  amountPaise: number,
) {
  const payout = await prisma.expertPayout.create({
    data: {
      expertProfileId: consultantProfileId,
      provider: "RAZORPAY",
      providerPayoutId: `pout_dbtier_${randomUUID()}`,
      amountPaise: BigInt(amountPaise),
      netAmountPaise: BigInt(amountPaise),
      status: "COMPLETED",
      method: "BANK_TRANSFER",
      idempotencyKey: `payout_dbtier_${randomUUID()}`,
      processedAt: new Date(),
    },
    select: { id: true },
  });
  await postLedgerTxn(prisma, {
    idempotencyKey: `payout:${payout.id}`,
    kind: "PAYOUT",
    payoutId: payout.id,
    postings: [
      {
        account: {
          kind: "CONSULTANT_PAYABLE",
          expertProfileId: consultantProfileId,
        },
        direction: "DEBIT",
        amountPaise,
      },
      { account: { kind: "CASH" }, direction: "CREDIT", amountPaise },
    ],
  });
  return payout.id;
}

/**
 * A captured ₹7,500 plan with its booking journal, and its three earnings paid:
 * ₹3,000 and ₹2,000 in the first payout, ₹1,000 in the second.
 */
async function seedPlanPaidInTwoPayouts() {
  const host = await seedHost();
  const buyer = await seedConsultee();
  const startsAt = futureAt(5, 9);
  const booking = await seedOneToOne(
    "subscription",
    host,
    buyer,
    { startsAt, endsAt: new Date(startsAt.getTime() + HOUR_MS) },
    {
      status: "APPROVED",
      isTentative: false,
      payment: {
        status: "SUCCEEDED",
        expiresAt: null,
        amount: PLAN_PRICE_PAISE,
      },
    },
  );
  const gatewayPaymentId = `pay_dbtier_${randomUUID()}`;
  const payment = await prisma.payment.update({
    where: { id: booking.payment!.id },
    data: { gatewayPaymentId },
    select: { id: true },
  });
  const consultantProfileId = host.expertProfileId;
  await postLedgerTxn(prisma, {
    idempotencyKey: `booking:${payment.id}`,
    kind: "BOOKING",
    paymentId: payment.id,
    postings: [
      {
        account: { kind: "GATEWAY_CLEARING" },
        direction: "DEBIT",
        amountPaise: 750_000,
      },
      {
        account: { kind: "PLATFORM_FEE" },
        direction: "CREDIT",
        amountPaise: 150_000,
      },
      {
        account: {
          kind: "CONSULTANT_PAYABLE",
          expertProfileId: consultantProfileId,
        },
        direction: "CREDIT",
        amountPaise: 600_000,
      },
    ],
  });
  const firstPayoutId = await seedCompletedPayout(consultantProfileId, 500_000);
  const secondPayoutId = await seedCompletedPayout(
    consultantProfileId,
    100_000,
  );
  for (const [cycleOrdinal, earning] of EARNINGS.entries()) {
    await prisma.expertEarnings.create({
      data: {
        expertProfileId: consultantProfileId,
        paymentId: payment.id,
        payoutId: cycleOrdinal < 2 ? firstPayoutId : secondPayoutId,
        grossAmountPaise: BigInt(earning.grossPaise),
        platformFeePaise: BigInt(earning.feePaise),
        expertSharePaise: BigInt(earning.sharePaise),
        cycleOrdinal,
        status: "PAID",
        paidAt: new Date(),
      },
    });
  }
  return {
    expertProfileId: consultantProfileId,
    paymentId: payment.id,
    gatewayPaymentId,
    firstPayoutId,
    secondPayoutId,
  };
}
type PaidPlan = Awaited<ReturnType<typeof seedPlanPaidInTwoPayouts>>;

/** The `payment.dispute.created` delivery for the whole payment. */
const deliverOpened = (disputeId: string, gatewayPaymentId: string) =>
  handleDisputeCreated(
    disputeId,
    gatewayPaymentId,
    PLAN_PRICE_PAISE,
    "INR",
    "goods_not_received",
    "open",
    Math.floor(Date.now() / 1000) + 5 * 24 * 3600,
    false,
    { phase: "chargeback", webhookEventId: `evt_dbtier_${randomUUID()}` },
  );

/** The `payment.dispute.lost` delivery: the bank took the whole payment back. */
const deliverLost = (disputeId: string, webhookEventId: string) =>
  handleDisputeUpdated(
    disputeId,
    "lost",
    null,
    null,
    PLAN_PRICE_PAISE,
    "chargeback",
    webhookEventId,
  );

/** Each journal matching `where`, as its sorted "<side> <account> <paise>" lines. */
async function journals(where: Prisma.LedgerTransactionWhereInput) {
  const rows = await prisma.ledgerTransaction.findMany({
    where,
    select: {
      entries: {
        select: {
          direction: true,
          amountPaise: true,
          account: { select: { kind: true } },
        },
      },
    },
  });
  return rows.map((row) =>
    row.entries
      .map((e) => `${e.direction} ${e.account.kind} ${Number(e.amountPaise)}`)
      .sort(),
  );
}

const clawbacksAgainst = (payoutId: string) =>
  journals({ payoutId, idempotencyKey: { startsWith: "clawback:" } });

/** Debits less credits on the expert's own ledger account of `kind`, in paise. */
async function balancePaise(
  kind: "CONSULTANT_PAYABLE" | "CONSULTANT_RECEIVABLE",
  consultantProfileId: string,
) {
  const entries = await prisma.ledgerEntry.findMany({
    where: { account: { kind, expertProfileId: consultantProfileId } },
    select: { direction: true, amountPaise: true },
  });
  return entries.reduce(
    (sum, e) =>
      sum + (e.direction === "DEBIT" ? 1 : -1) * Number(e.amountPaise),
    0,
  );
}

/** What the loss left on the ledger, the two payouts and the three earnings. */
async function books(plan: PaidPlan, disputeId: string) {
  const payouts = await Promise.all(
    [plan.firstPayoutId, plan.secondPayoutId].map((id) =>
      prisma.expertPayout.findUniqueOrThrow({
        where: { id },
        select: { status: true, clawbackAmountPaise: true },
      }),
    ),
  );
  const earnings = await prisma.expertEarnings.findMany({
    where: { paymentId: plan.paymentId },
    orderBy: { cycleOrdinal: "asc" },
    select: { status: true, refundedSharePaise: true },
  });
  return {
    clawbacksOnFirstPayout: await clawbacksAgainst(plan.firstPayoutId),
    clawbacksOnSecondPayout: await clawbacksAgainst(plan.secondPayoutId),
    saleReversals: await journals({
      idempotencyKey: `chargeback:${disputeId}`,
    }),
    payouts: payouts.map((p) => ({
      status: p.status,
      clawbackPaise: Number(p.clawbackAmountPaise),
    })),
    earnings: earnings.map((e) => ({
      status: e.status,
      reversedPaise: Number(e.refundedSharePaise),
    })),
    owedByExpertPaise: await balancePaise(
      "CONSULTANT_RECEIVABLE",
      plan.expertProfileId,
    ),
    payableToExpertPaise: await balancePaise(
      "CONSULTANT_PAYABLE",
      plan.expertProfileId,
    ),
  };
}

const AFTER_THE_LOSS = {
  clawbacksOnFirstPayout: [
    ["CREDIT CONSULTANT_PAYABLE 500000", "DEBIT CONSULTANT_RECEIVABLE 500000"],
  ],
  clawbacksOnSecondPayout: [
    ["CREDIT CONSULTANT_PAYABLE 100000", "DEBIT CONSULTANT_RECEIVABLE 100000"],
  ],
  saleReversals: [
    [
      "CREDIT GATEWAY_CLEARING 750000",
      "DEBIT CONSULTANT_PAYABLE 600000",
      "DEBIT PLATFORM_FEE 150000",
    ],
  ],
  payouts: [
    { status: "COMPLETED", clawbackPaise: 500_000 },
    { status: "COMPLETED", clawbackPaise: 100_000 },
  ],
  earnings: [
    { status: "REFUNDED", reversedPaise: 300_000 },
    { status: "REFUNDED", reversedPaise: 200_000 },
    { status: "REFUNDED", reversedPaise: 100_000 },
  ],
  owedByExpertPaise: 600_000,
  payableToExpertPaise: 0,
};

it("a lost dispute books ₹5,000 owed against the payout that paid two earnings and ₹1,000 against the other, and the same verdict delivered again posts nothing more", async () => {
  const plan = await seedPlanPaidInTwoPayouts();
  const disputeId = `disp_dbtier_${randomUUID()}`;
  await deliverOpened(disputeId, plan.gatewayPaymentId);
  // An open dispute takes nothing back from money already paid out.
  expect(await clawbacksAgainst(plan.firstPayoutId)).toEqual([]);
  expect(await clawbacksAgainst(plan.secondPayoutId)).toEqual([]);

  const lostEventId = `evt_dbtier_${randomUUID()}`;
  await deliverLost(disputeId, lostEventId);

  expect(
    await prisma.dispute.findMany({
      where: { paymentId: plan.paymentId },
      select: { disputeId: true, status: true },
    }),
  ).toEqual([{ disputeId, status: "LOST" }]);
  expect(await books(plan, disputeId)).toEqual(AFTER_THE_LOSS);

  await deliverLost(disputeId, lostEventId);

  expect(await books(plan, disputeId)).toEqual(AFTER_THE_LOSS);
});
