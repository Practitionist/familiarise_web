/**
 * A lost dispute on shares already paid out, on real Postgres: one ₹7,500 plan
 * payment whose three earnings (₹3,000, ₹2,000 and ₹1,000) left in two payouts,
 * the first two together. The loss books one receivable per payout, ₹5,000 and
 * ₹1,000, and the same verdict delivered again posts nothing more. A ₹6,000
 * plan of four weekly tranches with the first two paid out loses its unpaid
 * weeks first, newest first, as a refund does: ₹3,000 lost claws nothing back,
 * in one loss or in two parts, lost or refunded, in either order. A paid week
 * reversed in full gives back its own withheld tax.
 * Unless a case says so, no payout withheld tax, so the cash each one paid is
 * the share itself.
 */
import "./harness-discovery";
import { randomUUID } from "node:crypto";
import { Prisma } from "@prisma/client";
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
import { applyRefundCascade } from "../../../lib/payments/operations/refund";
import { refundEarnings } from "../../../lib/payments/payouts/earnings-service";
import {
  balancePaise,
  clawback,
  clawbacksAgainst,
  journals,
  seedCompletedPayout,
  tdsReversedPaise,
} from "./harness-payouts";

/** One plan earning; `payout` indexes the completed payout that paid it, null while unpaid and undated. */
type Tranche = {
  grossPaise: number;
  feePaise: number;
  sharePaise: number;
  payout: number | null;
};

/** The ₹7,500 plan's three earnings, all paid: the platform keeps a fifth of each. */
const PAID_IN_TWO_PAYOUTS: Tranche[] = [
  { grossPaise: 375_000, feePaise: 75_000, sharePaise: 300_000, payout: 0 },
  { grossPaise: 250_000, feePaise: 50_000, sharePaise: 200_000, payout: 0 },
  { grossPaise: 125_000, feePaise: 25_000, sharePaise: 100_000, payout: 1 },
];

/** A ₹6,000 plan of four weekly ₹1,500 tranches at a 20% fee: weeks one and two delivered and paid, three and four not yet. */
const WEEK = { grossPaise: 150_000, feePaise: 30_000, sharePaise: 120_000 };
const HALF_PAID_WEEKS: Tranche[] = [
  { ...WEEK, payout: 0 },
  { ...WEEK, payout: 0 },
  { ...WEEK, payout: null },
  { ...WEEK, payout: null },
];

const sum = (
  tranches: Tranche[],
  key: "grossPaise" | "feePaise" | "sharePaise",
) => tranches.reduce((total, t) => total + t[key], 0);

/** An earning of another booking paid out alongside the plan's weeks, at its own fee. */
type OtherEarning = { grossPaise: number; sharePaise: number };

/**
 * A captured plan of `pricePaise` with its booking journal, its tranches, and
 * each payout paying the tranches it indexes; `tdsRateBps` withholds that rate
 * of the gross it pays, and `withFirstPayout` is a consultation's earning the
 * first payout also paid.
 */
async function seedPlan(
  pricePaise: number,
  tranches: Tranche[],
  tdsRateBps?: number,
  withFirstPayout?: OtherEarning,
) {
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
      payment: { status: "SUCCEEDED", expiresAt: null, amount: pricePaise },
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
        amountPaise: pricePaise,
      },
      {
        account: { kind: "PLATFORM_FEE" },
        direction: "CREDIT",
        amountPaise: sum(tranches, "feePaise"),
      },
      {
        account: {
          kind: "EXPERT_PAYABLE",
          expertProfileId: consultantProfileId,
        },
        direction: "CREDIT",
        amountPaise: sum(tranches, "sharePaise"),
      },
    ],
  });
  const payoutIds: string[] = [];
  for (const t of tranches) {
    if (t.payout === null || payoutIds[t.payout]) continue;
    const other = t.payout === 0 ? withFirstPayout : undefined;
    const paidPaise =
      sum(
        tranches.filter((o) => o.payout === t.payout),
        "sharePaise",
      ) + (other?.sharePaise ?? 0);
    const paidGross =
      sum(
        tranches.filter((o) => o.payout === t.payout),
        "grossPaise",
      ) + (other?.grossPaise ?? 0);
    payoutIds[t.payout] = await seedCompletedPayout(
      consultantProfileId,
      paidPaise,
      tdsRateBps
        ? { paise: (paidGross * tdsRateBps) / 10_000, rateBps: tdsRateBps }
        : undefined,
    );
  }
  for (const [cycleOrdinal, t] of tranches.entries()) {
    const paid = t.payout !== null;
    await prisma.expertEarnings.create({
      data: {
        expertProfileId: consultantProfileId,
        paymentId: payment.id,
        payoutId: paid ? payoutIds[t.payout!] : null,
        grossAmountPaise: BigInt(t.grossPaise),
        platformFeePaise: BigInt(t.feePaise),
        expertSharePaise: BigInt(t.sharePaise),
        cycleOrdinal,
        status: paid ? "PAID" : "PENDING",
        paidAt: paid ? new Date() : null,
        holdUntilAt: null,
      },
    });
  }
  if (withFirstPayout) {
    const consultationAt = futureAt(2, 9);
    const consultation = await seedOneToOne(
      "consultation",
      host,
      buyer,
      {
        startsAt: consultationAt,
        endsAt: new Date(consultationAt.getTime() + HOUR_MS),
      },
      {
        status: "APPROVED",
        isTentative: false,
        payment: {
          status: "SUCCEEDED",
          expiresAt: null,
          amount: withFirstPayout.grossPaise,
        },
      },
    );
    await prisma.expertEarnings.create({
      data: {
        expertProfileId: consultantProfileId,
        paymentId: consultation.payment!.id,
        payoutId: payoutIds[0],
        grossAmountPaise: BigInt(withFirstPayout.grossPaise),
        platformFeePaise: BigInt(
          withFirstPayout.grossPaise - withFirstPayout.sharePaise,
        ),
        expertSharePaise: BigInt(withFirstPayout.sharePaise),
        status: "PAID",
        paidAt: new Date(),
      },
    });
  }
  return {
    expertProfileId: consultantProfileId,
    paymentId: payment.id,
    gatewayPaymentId,
    payoutIds,
  };
}
type SeededPlan = Awaited<ReturnType<typeof seedPlan>>;

/** The `payment.dispute.created` delivery for `amountPaise` of the payment. */
const deliverOpened = (
  disputeId: string,
  gatewayPaymentId: string,
  amountPaise: number,
) =>
  handleDisputeCreated(
    disputeId,
    gatewayPaymentId,
    amountPaise,
    "INR",
    "goods_not_received",
    "open",
    Math.floor(Date.now() / 1000) + 5 * 24 * 3600,
    false,
    { phase: "chargeback", webhookEventId: `evt_dbtier_${randomUUID()}` },
  );

/** The `payment.dispute.lost` delivery: the bank took `amountPaise` back. */
const deliverLost = (
  disputeId: string,
  webhookEventId: string,
  amountPaise: number,
) =>
  handleDisputeUpdated(
    disputeId,
    "lost",
    null,
    null,
    amountPaise,
    "chargeback",
    webhookEventId,
  );

/** What the loss left on the ledger, each payout and each tranche, in plan order. */
async function books(plan: SeededPlan, disputeId: string) {
  const payouts = await prisma.expertPayout.findMany({
    where: { id: { in: plan.payoutIds } },
    select: { id: true, status: true, clawbackAmountPaise: true },
  });
  const earnings = await prisma.expertEarnings.findMany({
    where: { paymentId: plan.paymentId },
    orderBy: { cycleOrdinal: "asc" },
    select: { status: true, refundedSharePaise: true },
  });
  return {
    clawbacks: await Promise.all(plan.payoutIds.map(clawbacksAgainst)),
    saleReversals: await journals({
      idempotencyKey: `chargeback:${disputeId}`,
    }),
    payouts: plan.payoutIds.map((id) => {
      const p = payouts.find((row) => row.id === id)!;
      return {
        status: p.status,
        clawbackPaise: Number(p.clawbackAmountPaise),
      };
    }),
    earnings: earnings.map((e) => ({
      status: e.status,
      reversedPaise: Number(e.refundedSharePaise),
    })),
    owedByExpertPaise: await balancePaise(
      "EXPERT_RECEIVABLE",
      plan.expertProfileId,
    ),
    payableToExpertPaise: await balancePaise(
      "EXPERT_PAYABLE",
      plan.expertProfileId,
    ),
  };
}

const AFTER_THE_LOSS = {
  clawbacks: [[clawback(500_000)], [clawback(100_000)]],
  saleReversals: [
    [
      "CREDIT GATEWAY_CLEARING 750000",
      "DEBIT EXPERT_PAYABLE 600000",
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
  const plan = await seedPlan(750_000, PAID_IN_TWO_PAYOUTS);
  const disputeId = `disp_dbtier_${randomUUID()}`;
  await deliverOpened(disputeId, plan.gatewayPaymentId, 750_000);
  // An open dispute takes nothing back from money already paid out.
  expect(await Promise.all(plan.payoutIds.map(clawbacksAgainst))).toEqual([
    [],
    [],
  ]);

  const lostEventId = `evt_dbtier_${randomUUID()}`;
  await deliverLost(disputeId, lostEventId, 750_000);

  expect(
    await prisma.dispute.findMany({
      where: { paymentId: plan.paymentId },
      select: { disputeId: true, status: true },
    }),
  ).toEqual([{ disputeId, status: "LOST" }]);
  expect(await books(plan, disputeId)).toEqual(AFTER_THE_LOSS);

  await deliverLost(disputeId, lostEventId, 750_000);

  expect(await books(plan, disputeId)).toEqual(AFTER_THE_LOSS);
});

/** The chargeback journal reversing `lostPaise` of the ₹6,000 sale: a fifth from the fee, the rest from the expert. */
const halfPaidSaleReversal = (lostPaise: number) => [
  [
    `CREDIT GATEWAY_CLEARING ${lostPaise}`,
    `DEBIT EXPERT_PAYABLE ${(lostPaise * 4) / 5}`,
    `DEBIT PLATFORM_FEE ${lostPaise / 5}`,
  ],
];

it.each([
  [
    "₹6,000 takes the two unpaid weeks and claws ₹2,400 back from the two paid ones",
    600_000,
    {
      clawbacks: [[clawback(240_000)]],
      saleReversals: halfPaidSaleReversal(600_000),
      payouts: [{ status: "COMPLETED", clawbackPaise: 240_000 }],
      earnings: HALF_PAID_WEEKS.map(() => ({
        status: "REFUNDED",
        reversedPaise: 120_000,
      })),
      owedByExpertPaise: 240_000,
      payableToExpertPaise: 0,
    },
  ],
  [
    "₹3,000 takes its ₹2,400 expert share from the two unpaid weeks and claws nothing back",
    300_000,
    {
      clawbacks: [[]],
      saleReversals: halfPaidSaleReversal(300_000),
      payouts: [{ status: "COMPLETED", clawbackPaise: 0 }],
      earnings: [
        { status: "PAID", reversedPaise: 0 },
        { status: "PAID", reversedPaise: 0 },
        { status: "REFUNDED", reversedPaise: 120_000 },
        { status: "REFUNDED", reversedPaise: 120_000 },
      ],
      owedByExpertPaise: 0,
      payableToExpertPaise: 0,
    },
  ],
])(
  "a lost dispute on a ₹6,000 plan with two of four weekly tranches paid out: %s",
  async (_case, lostPaise, expected) => {
    const plan = await seedPlan(600_000, HALF_PAID_WEEKS);
    const disputeId = `disp_dbtier_${randomUUID()}`;
    await deliverOpened(disputeId, plan.gatewayPaymentId, lostPaise);

    await deliverLost(disputeId, `evt_dbtier_${randomUUID()}`, lostPaise);

    expect(await books(plan, disputeId)).toEqual(expected);
  },
);

/** A dispute of `paise` opened and lost in full through the webhook handlers. */
async function loseDispute(plan: SeededPlan, paise: number) {
  const disputeId = `disp_dbtier_${randomUUID()}`;
  await deliverOpened(disputeId, plan.gatewayPaymentId, paise);
  await deliverLost(disputeId, `evt_dbtier_${randomUUID()}`, paise);
}

/** A gateway refund of `paise` settled and cascaded as the reconcile sweep does. */
async function refundAtGateway(plan: SeededPlan, paise: number) {
  const refund = await prisma.refund.create({
    data: {
      paymentId: plan.paymentId,
      amountPaise: BigInt(paise),
      status: "SUCCEEDED",
      refundId: `rfnd_dbtier_${randomUUID()}`,
      paymentGateway: "RAZORPAY",
    },
    select: { id: true },
  });
  await prisma.$transaction(
    (tx) =>
      applyRefundCascade(tx, {
        paymentId: plan.paymentId,
        refundId: refund.id,
        amountPaise: paise,
        reason: "Gateway refund reconciled",
        initiatedByUserId: null,
      }),
    { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
  );
}

type MoneyBack = { door: "lost" | "refund"; paise: number };
const takeBack = (plan: SeededPlan, { door, paise }: MoneyBack) =>
  door === "lost" ? loseDispute(plan, paise) : refundAtGateway(plan, paise);

/** Each tranche in plan order, and what the expert owes back. */
async function tranchesAndDebt(plan: SeededPlan) {
  const earnings = await prisma.expertEarnings.findMany({
    where: { paymentId: plan.paymentId },
    orderBy: { cycleOrdinal: "asc" },
    select: { status: true, refundedSharePaise: true },
  });
  return {
    earnings: earnings.map((e) => ({
      status: e.status,
      reversedPaise: Number(e.refundedSharePaise),
    })),
    owedByExpertPaise: await balancePaise(
      "EXPERT_RECEIVABLE",
      plan.expertProfileId,
    ),
  };
}

const lost = (paise: number): MoneyBack => ({ door: "lost", paise });
const refunded = (paise: number): MoneyBack => ({ door: "refund", paise });

it.each<[string, MoneyBack[]]>([
  ["₹900 lost, then ₹2,100 lost", [lost(90_000), lost(210_000)]],
  ["₹2,100 lost, then ₹900 lost", [lost(210_000), lost(90_000)]],
  ["₹2,100 refunded, then ₹900 lost", [refunded(210_000), lost(90_000)]],
  ["₹2,100 lost, then ₹900 refunded", [lost(210_000), refunded(90_000)]],
])(
  "₹3,000 back from the ₹6,000 plan in two parts reverses the two unpaid weeks whatever the order: %s",
  async (_case, parts) => {
    const plan = await seedPlan(600_000, HALF_PAID_WEEKS);
    for (const part of parts) await takeBack(plan, part);

    expect(await tranchesAndDebt(plan)).toEqual({
      earnings: [
        { status: "PAID", reversedPaise: 0 },
        { status: "PAID", reversedPaise: 0 },
        { status: "REFUNDED", reversedPaise: 120_000 },
        { status: "REFUNDED", reversedPaise: 120_000 },
      ],
      owedByExpertPaise: 0,
    });
  },
);

it.each<[string, MoneyBack]>([
  ["lost", lost(450_000)],
  ["refunded", refunded(450_000)],
])(
  "₹4,500 %s on the plan whose paid weeks withheld 5%% tax: the newest paid week is reversed in full with its own ₹75 of tax, and the expert owes the ₹1,125 it paid net",
  async (_case, part) => {
    // Weeks one and two (₹1,500 gross each) left in one ₹2,400 payout that withheld ₹150.
    const plan = await seedPlan(600_000, HALF_PAID_WEEKS, 500);
    await takeBack(plan, part);

    expect(await tranchesAndDebt(plan)).toEqual({
      earnings: [
        { status: "PAID", reversedPaise: 0 },
        { status: "REFUNDED", reversedPaise: 120_000 },
        { status: "REFUNDED", reversedPaise: 120_000 },
        { status: "REFUNDED", reversedPaise: 120_000 },
      ],
      owedByExpertPaise: 112_500,
    });
    expect(await tdsReversedPaise(plan.payoutIds[0])).toBe(7_500);
  },
);

it("the dev mock's forced ₹4,500 refund gives back the newest paid week's own ₹75 of tax", async () => {
  const plan = await seedPlan(600_000, HALF_PAID_WEEKS, 500);
  await prisma.$transaction((tx) =>
    refundEarnings(plan.paymentId, {
      forceRefund: true,
      refundAmount: 450_000,
      paymentAmount: 600_000,
      tx,
    }),
  );

  expect(await tdsReversedPaise(plan.payoutIds[0])).toBe(7_500);
});

it.each<[string, MoneyBack]>([
  ["lost", lost(450_000)],
  ["refunded", refunded(450_000)],
])(
  "₹4,500 %s when the plan's paid weeks shared a payout with a fee-free ₹1,000 consultation: the tax given back plus the debt is the ₹1,200 week reversed",
  async (_case, part) => {
    // One ₹3,400 payout (₹4,000 gross, ₹200 withheld at 5%): two ₹1,200 weeks at ₹1,500 gross and the consultation at ₹1,000 gross.
    const plan = await seedPlan(600_000, HALF_PAID_WEEKS, 500, {
      grossPaise: 100_000,
      sharePaise: 100_000,
    });
    await takeBack(plan, part);

    const owed = (await tranchesAndDebt(plan)).owedByExpertPaise;
    const taxBack = await tdsReversedPaise(plan.payoutIds[0]);
    expect({ owed, taxBack }).toEqual({ owed: 112_500, taxBack: 7_500 });
  },
);
