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
  handleRefundCreated,
} from "../../../app/api/webhooks/utils";
import { postLedgerTxn } from "../../../lib/payments/ledger/post";
import { applyRefundCascade } from "../../../lib/payments/operations/refund";
import { refundEarnings } from "../../../lib/payments/payouts/earnings-service";
import { earningsGrossPaise } from "../../../lib/payments/payouts/consultant-tds";
import { prorate } from "../../../lib/payments/utils/money";
import { DISPUTE_FIGURE_MISMATCH_PREFIX } from "../../../lib/payments/dispute-status";
import { readRefundNeedsHuman } from "../../../lib/backoffice/needs-human";
import { refundNeedsSchema } from "../../../components/dashboard/backoffice/refunds/refund-needs";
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
  const lostEventId = `evt_dbtier_${randomUUID()}`;
  await deliverOpened(disputeId, plan.gatewayPaymentId, paise);
  await deliverLost(disputeId, lostEventId, paise);
  return { disputeId, lostEventId };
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
const takeBack = async (plan: SeededPlan, { door, paise }: MoneyBack) => {
  if (door === "lost") await loseDispute(plan, paise);
  else await refundAtGateway(plan, paise);
};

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

/**
 * A ₹1,000 sale of one ₹800 share, half refunded before its payout: the payout
 * pays the ₹400 left and withholds 5% of the ₹500 gross the payout reads, ₹25.
 * `cycleOrdinal` null makes the earning a consultation's instead of a plan week's.
 */
async function seedHalfRefundedThenPaid(cycleOrdinal: 0 | null) {
  const sale = await seedPlan(100_000, [
    { grossPaise: 100_000, feePaise: 20_000, sharePaise: 80_000, payout: null },
  ]);
  if (cycleOrdinal === null) {
    await prisma.expertEarnings.updateMany({
      where: { paymentId: sale.paymentId },
      data: { cycleOrdinal: null },
    });
  }
  await refundAtGateway(sale, 50_000);
  const earning = await prisma.expertEarnings.findFirstOrThrow({
    where: { paymentId: sale.paymentId },
    select: { id: true, expertSharePaise: true, refundedSharePaise: true },
  });
  const paidPaise =
    Number(earning.expertSharePaise) - Number(earning.refundedSharePaise);
  const withheldPaise = prorate(
    await earningsGrossPaise(prisma, { id: earning.id }, paidPaise),
    500,
    10_000,
  );
  const payoutId = await seedCompletedPayout(sale.expertProfileId, paidPaise, {
    paise: withheldPaise,
    rateBps: 500,
  });
  await prisma.expertEarnings.update({
    where: { id: earning.id },
    data: { status: "PAID", payoutId, paidAt: new Date() },
  });
  return { ...sale, payoutIds: [payoutId] };
}

/** The tax given back on the sale's payout and what the expert owes back, as one figure each. */
async function taxBackAndOwed(sale: SeededPlan) {
  return {
    taxBackPaise: await tdsReversedPaise(sale.payoutIds[0]),
    owedByExpertPaise: await balancePaise(
      "EXPERT_RECEIVABLE",
      sale.expertProfileId,
    ),
  };
}

describe("the tax a paid earning gives back is what its payout withheld on it, whatever was refunded before the payout", () => {
  it("a payout after a ₹500 refund pays ₹375 and withholds ₹25, and with nothing reversed after it nothing comes back", async () => {
    const sale = await seedHalfRefundedThenPaid(0);

    const payout = await prisma.expertPayout.findUniqueOrThrow({
      where: { id: sale.payoutIds[0] },
      select: { tdsAmountPaise: true, netAmountPaise: true },
    });
    expect({
      withheldPaise: Number(payout.tdsAmountPaise),
      cashPaise: Number(payout.netAmountPaise),
      ...(await taxBackAndOwed(sale)),
    }).toEqual({
      withheldPaise: 2_500,
      cashPaise: 37_500,
      taxBackPaise: 0,
      owedByExpertPaise: 0,
    });
  });

  it.each<[string, 0 | null, MoneyBack]>([
    ["a plan week, refunded", 0, refunded(50_000)],
    ["a plan week, lost", 0, lost(50_000)],
    ["a consultation, refunded", null, refunded(50_000)],
    ["a consultation, lost", null, lost(50_000)],
  ])(
    "the other ₹500 taken back after the payout gives back the ₹25 withheld and claws back the ₹375 paid: %s",
    async (_case, cycleOrdinal, part) => {
      const sale = await seedHalfRefundedThenPaid(cycleOrdinal);
      await takeBack(sale, part);

      expect(await taxBackAndOwed(sale)).toEqual({
        taxBackPaise: 2_500,
        owedByExpertPaise: 37_500,
      });
      expect(await clawbacksAgainst(sale.payoutIds[0])).toEqual([
        clawback(37_500),
      ]);
    },
  );

  it.each<[string, 0 | null]>([
    ["a plan week", 0],
    ["a consultation", null],
  ])(
    "₹170 and then ₹330 refunded after the payout give back ₹25 and claw back ₹375 in all: %s",
    async (_case, cycleOrdinal) => {
      const sale = await seedHalfRefundedThenPaid(cycleOrdinal);
      await refundAtGateway(sale, 17_000);
      await refundAtGateway(sale, 33_000);

      expect(await taxBackAndOwed(sale)).toEqual({
        taxBackPaise: 2_500,
        owedByExpertPaise: 37_500,
      });
    },
  );

  it("the dev mock's forced refund of the other ₹500 gives back the ₹25 withheld", async () => {
    const sale = await seedHalfRefundedThenPaid(0);
    await prisma.$transaction((tx) =>
      refundEarnings(sale.paymentId, {
        forceRefund: true,
        refundAmount: 50_000,
        paymentAmount: 100_000,
        tx,
      }),
    );

    expect(await tdsReversedPaise(sale.payoutIds[0])).toBe(2_500);
  });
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

/**
 * What the refunds and losses left: the earnings reversed and owed, the tax
 * given back, each refund and chargeback journal as its sorted lines (in a
 * fixed order, so two event orders compare), and the operator items raised
 * for money the bank took twice.
 */
async function moneyBack(plan: SeededPlan) {
  const state = await tranchesAndDebt(plan);
  const txns = await prisma.ledgerTransaction.findMany({
    where: {
      paymentId: plan.paymentId,
      NOT: { idempotencyKey: { startsWith: "booking:" } },
    },
    select: {
      idempotencyKey: true,
      entries: {
        select: {
          direction: true,
          amountPaise: true,
          account: { select: { kind: true } },
        },
      },
    },
  });
  const items = await prisma.systemEvent.findMany({
    where: { correlationId: { startsWith: DISPUTE_FIGURE_MISMATCH_PREFIX } },
    select: { context: true },
  });
  return {
    earningsReversedPaise: state.earnings.reduce(
      (total, e) => total + e.reversedPaise,
      0,
    ),
    owedByExpertPaise: state.owedByExpertPaise,
    taxBackPaise: await tdsReversedPaise(plan.payoutIds[0]),
    expertPayableDebitedPaise: txns
      .flatMap((t) => t.entries)
      .filter(
        (e) => e.account.kind === "EXPERT_PAYABLE" && e.direction === "DEBIT",
      )
      .reduce((total, e) => total + Number(e.amountPaise), 0),
    journals: txns
      .map((t) => [
        t.idempotencyKey.split(":")[0],
        ...t.entries
          .map(
            (e) => `${e.direction} ${e.account.kind} ${Number(e.amountPaise)}`,
          )
          .sort(),
      ])
      .sort((a, b) => a.join().localeCompare(b.join())),
    takenTwice: items
      .map((i) => i.context as { paymentId?: string; takenTwicePaise?: number })
      .filter((c) => c.paymentId === plan.paymentId)
      .map((c) => c.takenTwicePaise),
  };
}

const chargeback = (paise: number) => [
  "chargeback",
  `CREDIT GATEWAY_CLEARING ${paise}`,
  `DEBIT EXPERT_PAYABLE ${(paise * 4) / 5}`,
  `DEBIT PLATFORM_FEE ${paise / 5}`,
];

it.each<
  [string, MoneyBack[], MoneyBack[], Awaited<ReturnType<typeof moneyBack>>]
>([
  [
    "₹2,100 refunded and ₹900 lost: the loss books its whole ₹900",
    [refunded(210_000), lost(90_000)],
    [lost(90_000), refunded(210_000)],
    {
      earningsReversedPaise: 240_000,
      owedByExpertPaise: 0,
      taxBackPaise: 0,
      expertPayableDebitedPaise: 240_000,
      journals: [
        chargeback(90_000),
        [
          "refund",
          "CREDIT GATEWAY_CLEARING 210000",
          "DEBIT EXPERT_PAYABLE 120000",
          "DEBIT EXPERT_PAYABLE 48000",
          "DEBIT PLATFORM_FEE 42000",
        ],
      ],
      takenTwice: [],
    },
  ],
  [
    "₹3,000 refunded and ₹3,000 lost: every week reversed and the paid two owed back",
    [refunded(300_000), lost(300_000)],
    [lost(300_000), refunded(300_000)],
    {
      earningsReversedPaise: 480_000,
      owedByExpertPaise: 240_000,
      taxBackPaise: 0,
      expertPayableDebitedPaise: 480_000,
      journals: [
        chargeback(300_000),
        [
          "refund",
          "CREDIT GATEWAY_CLEARING 300000",
          "DEBIT EXPERT_PAYABLE 120000",
          "DEBIT EXPERT_PAYABLE 120000",
          "DEBIT PLATFORM_FEE 60000",
        ],
      ],
      takenTwice: [],
    },
  ],
])(
  "a loss counts in full up to what is left of the sale, in either order: %s",
  async (_case, oneOrder, otherOrder, expected) => {
    const first = await seedPlan(600_000, HALF_PAID_WEEKS);
    for (const part of oneOrder) await takeBack(first, part);
    const second = await seedPlan(600_000, HALF_PAID_WEEKS);
    for (const part of otherOrder) await takeBack(second, part);

    expect(await moneyBack(first)).toEqual(expected);
    expect(await moneyBack(second)).toEqual(expected);
  },
);

it("the bank taking the whole ₹6,000 after ₹3,000 was refunded reverses only the ₹3,000 left and raises the other ₹3,000 once for a person", async () => {
  const plan = await seedPlan(600_000, HALF_PAID_WEEKS);
  await refundAtGateway(plan, 300_000);
  const { disputeId, lostEventId } = await loseDispute(plan, 600_000);
  const expected = {
    earningsReversedPaise: 480_000,
    owedByExpertPaise: 240_000,
    taxBackPaise: 0,
    expertPayableDebitedPaise: 480_000,
    journals: [
      chargeback(300_000),
      [
        "refund",
        "CREDIT GATEWAY_CLEARING 300000",
        "DEBIT EXPERT_PAYABLE 120000",
        "DEBIT EXPERT_PAYABLE 120000",
        "DEBIT PLATFORM_FEE 60000",
      ],
    ],
    takenTwice: [300_000],
  };
  expect(await moneyBack(plan)).toEqual(expected);

  await deliverLost(disputeId, lostEventId, 600_000);

  expect(await moneyBack(plan)).toEqual(expected);
});

it("two losses of ₹4,000 on the ₹6,000 plan: the second reverses only the ₹2,000 left and raises the other ₹2,000 for a person", async () => {
  const plan = await seedPlan(600_000, HALF_PAID_WEEKS);
  await loseDispute(plan, 400_000);
  await loseDispute(plan, 400_000);

  expect(await moneyBack(plan)).toEqual({
    earningsReversedPaise: 480_000,
    owedByExpertPaise: 240_000,
    taxBackPaise: 0,
    expertPayableDebitedPaise: 480_000,
    journals: [chargeback(200_000), chargeback(400_000)],
    takenTwice: [200_000],
  });
});

/** The plan's earnings reversed and each account's net movement across its refund and chargeback journals. */
async function roundedTotals(plan: SeededPlan) {
  const { earningsReversedPaise, journals } = await moneyBack(plan);
  const net = new Map<string, number>();
  for (const [, ...lines] of journals) {
    for (const line of lines) {
      const [side, account, paise] = line.split(" ");
      net.set(
        `${side} ${account}`,
        (net.get(`${side} ${account}`) ?? 0) + Number(paise),
      );
    }
  }
  return {
    earningsReversedPaise,
    ledger: Object.fromEntries([...net].sort(([a], [b]) => a.localeCompare(b))),
  };
}

it("two 1p losses reverse what one 2p loss reverses, on the earnings and on the ledger", async () => {
  const split = await seedPlan(600_000, HALF_PAID_WEEKS);
  await loseDispute(split, 1);
  await loseDispute(split, 1);
  const whole = await seedPlan(600_000, HALF_PAID_WEEKS);
  await loseDispute(whole, 2);

  const expected = {
    earningsReversedPaise: 1,
    ledger: {
      "CREDIT GATEWAY_CLEARING": 2,
      "DEBIT EXPERT_PAYABLE": 1,
      "DEBIT PLATFORM_FEE": 1,
    },
  };
  expect(await roundedTotals(split)).toEqual(expected);
  expect(await roundedTotals(whole)).toEqual(expected);
});

it.each<[string, MoneyBack[]]>([
  ["refunded first", [refunded(100_001), lost(100_001)]],
  ["lost first", [lost(100_001), refunded(100_001)]],
])(
  "₹1,000.01 refunded and ₹1,000.01 lost round as one ₹2,000.02, %s",
  async (_case, parts) => {
    const plan = await seedPlan(600_000, HALF_PAID_WEEKS);
    for (const part of parts) await takeBack(plan, part);

    // 80% of 200,002 is 160,001.6: the expert gives back 160,001 and the fee the other 40,001.
    expect(await roundedTotals(plan)).toEqual({
      earningsReversedPaise: 160_001,
      ledger: {
        "CREDIT GATEWAY_CLEARING": 200_002,
        "DEBIT EXPERT_PAYABLE": 160_001,
        "DEBIT PLATFORM_FEE": 40_001,
      },
    });
  },
);

/** A gateway refund of `paise` reserved and sent, not yet confirmed. */
const reserveRefund = (plan: SeededPlan, paise: number) =>
  prisma.refund.create({
    data: {
      paymentId: plan.paymentId,
      amountPaise: BigInt(paise),
      status: "PENDING",
      refundId: `rfnd_dbtier_${randomUUID()}`,
      paymentGateway: "RAZORPAY",
    },
    select: { id: true },
  });

/** The gateway's answer on a reserved refund, recorded and cascaded as the reconcile sweep does. */
const settleReserved = (
  plan: SeededPlan,
  refundId: string,
  paise: number,
  status: "SUCCEEDED" | "FAILED",
) =>
  prisma.$transaction(
    async (tx) => {
      await tx.refund.updateMany({
        where: { id: refundId, status: "PENDING" },
        data: { status },
      });
      if (status === "SUCCEEDED") {
        await applyRefundCascade(tx, {
          paymentId: plan.paymentId,
          refundId,
          amountPaise: paise,
          reason: "Gateway refund reconciled",
          initiatedByUserId: null,
        });
      }
    },
    { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
  );

const SALE_REVERSED_ONCE = {
  earningsReversedPaise: 480_000,
  owedByExpertPaise: 240_000,
  taxBackPaise: 0,
  expertPayableDebitedPaise: 480_000,
};

it("refund confirmed, then the whole ₹6,000 taken: ₹3,000 each reverses the sale and the loss raises the other ₹3,000", async () => {
  const plan = await seedPlan(600_000, HALF_PAID_WEEKS);
  await refundAtGateway(plan, 300_000);
  await loseDispute(plan, 600_000);
  expect(await moneyBack(plan)).toMatchObject({
    ...SALE_REVERSED_ONCE,
    journals: [chargeback(300_000), expect.arrayContaining(["refund"])],
    takenTwice: [300_000],
  });
});

it("refund pending at the loss, then confirmed: the loss reverses the whole sale, the refund nothing, and the confirmation raises the ₹3,000 taken twice", async () => {
  const plan = await seedPlan(600_000, HALF_PAID_WEEKS);
  const refund = await reserveRefund(plan, 300_000);
  await loseDispute(plan, 600_000);
  await settleReserved(plan, refund.id, 300_000, "SUCCEEDED");
  expect(
    await prisma.refund.findUniqueOrThrow({
      where: { id: refund.id },
      select: { status: true },
    }),
  ).toEqual({ status: "SUCCEEDED" });
  expect(await moneyBack(plan)).toEqual({
    ...SALE_REVERSED_ONCE,
    journals: [chargeback(600_000)],
    takenTwice: [300_000],
  });
});

it("refund pending at the loss, then failed: the loss reverses the whole sale and nothing was taken twice", async () => {
  const plan = await seedPlan(600_000, HALF_PAID_WEEKS);
  const refund = await reserveRefund(plan, 300_000);
  await loseDispute(plan, 600_000);
  await settleReserved(plan, refund.id, 300_000, "FAILED");
  expect(await moneyBack(plan)).toEqual({
    ...SALE_REVERSED_ONCE,
    journals: [chargeback(600_000)],
    takenTwice: [],
  });
});

/** A dispute the bank decided against the payment, written as the verdict leaves it. */
const lostDisputeRow = (plan: SeededPlan, takenPaise: number) =>
  prisma.dispute.create({
    data: {
      paymentId: plan.paymentId,
      disputeId: `disp_dbtier_${randomUUID()}`,
      amountPaise: BigInt(takenPaise),
      deductedAmountPaise: BigInt(takenPaise),
      decidedAt: new Date(),
      reason: "goods_not_received",
      status: "LOST",
      paymentGateway: "RAZORPAY",
    },
  });

describe("the refunds guard records what happened and still refuses issuing past the payment", () => {
  it("records a refund the gateway paid after the bank took the whole ₹6,000", async () => {
    const plan = await seedPlan(600_000, HALF_PAID_WEEKS);
    const refund = await reserveRefund(plan, 300_000);
    await lostDisputeRow(plan, 600_000);

    await prisma.refund.update({
      where: { id: refund.id },
      data: { status: "SUCCEEDED" },
    });

    expect(
      await prisma.refund.findUniqueOrThrow({
        where: { id: refund.id },
        select: { status: true },
      }),
    ).toEqual({ status: "SUCCEEDED" });
  });

  it("refuses a new refund once the bank took the whole ₹6,000", async () => {
    const plan = await seedPlan(600_000, HALF_PAID_WEEKS);
    await lostDisputeRow(plan, 600_000);

    await expect(reserveRefund(plan, 100)).rejects.toThrow(
      /payment_refunds_within_amount/,
    );
  });

  it("refuses a succeeded refund on our own rail with no gateway refund id once the bank took the whole ₹6,000", async () => {
    const plan = await seedPlan(600_000, HALF_PAID_WEEKS);
    await lostDisputeRow(plan, 600_000);

    await expect(
      prisma.refund.create({
        data: {
          paymentId: plan.paymentId,
          amountPaise: BigInt(100),
          status: "SUCCEEDED",
          refundId: `internal_${randomUUID()}`,
          paymentGateway: "RAZORPAY",
        },
      }),
    ).rejects.toThrow(/payment_refunds_within_amount/);
  });

  it("refuses moving a failed ₹3,000 refund back to pending once the bank took the whole ₹6,000", async () => {
    const plan = await seedPlan(600_000, HALF_PAID_WEEKS);
    await lostDisputeRow(plan, 600_000);
    const failed = await prisma.refund.create({
      data: {
        paymentId: plan.paymentId,
        amountPaise: BigInt(300_000),
        status: "FAILED",
        refundId: `rfnd_dbtier_${randomUUID()}`,
        paymentGateway: "RAZORPAY",
      },
      select: { id: true },
    });

    await expect(
      prisma.refund.update({
        where: { id: failed.id },
        data: { status: "PENDING" },
      }),
    ).rejects.toThrow(/payment_refunds_within_amount/);
  });
});

it("a refund found at the gateway after the bank took the whole sale books nothing and raises one item, however often it is delivered", async () => {
  const plan = await seedPlan(600_000, HALF_PAID_WEEKS);
  await loseDispute(plan, 600_000);
  const { paymentIntent } = await prisma.payment.findUniqueOrThrow({
    where: { id: plan.paymentId },
    select: { paymentIntent: true },
  });
  const gatewayRefundId = `rfnd_dbtier_${randomUUID()}`;
  const deliver = () =>
    handleRefundCreated(
      gatewayRefundId,
      paymentIntent,
      300_000,
      "INR",
      "processed",
      plan.gatewayPaymentId,
    );

  await deliver();
  await deliver();

  expect({
    rows: await prisma.refund.count({ where: { refundId: gatewayRefundId } }),
    items: await prisma.systemEvent.count({
      where: { correlationId: `refund-unmatched:${gatewayRefundId}` },
    }),
  }).toEqual({ rows: 0, items: 1 });
});

/** The Refunds "needs a person" rows for one payment, as an administrator's list reads them. */
/** The sale's rows as the Refunds screen parses them from the needs-human route. */
const listedFor = async (plan: SeededPlan) =>
  refundNeedsSchema
    .parse(JSON.parse(JSON.stringify({ items: await readRefundNeedsHuman() })))
    .items.filter((item) => item.paymentId === plan.paymentId)
    .map((item) => item.message)
    .sort();

/** ₹6,000 paid, ₹2,000 refunded, then the bank takes the whole ₹6,000; `pendingPaise` is a refund of ours still pending at the loss. */
async function seedLateRefundCase(lostPaise: number, pendingPaise?: number) {
  const plan = await seedPlan(600_000, HALF_PAID_WEEKS);
  if (lostPaise === 600_000) await refundAtGateway(plan, 200_000);
  const reserved = pendingPaise
    ? await prisma.refund.create({
        data: {
          paymentId: plan.paymentId,
          amountPaise: BigInt(pendingPaise),
          status: "PENDING",
          refundId: `rfnd_dbtier_${randomUUID()}`,
          paymentGateway: "RAZORPAY",
        },
        select: { id: true, refundId: true },
      })
    : null;
  const { disputeId } = await loseDispute(plan, lostPaise);
  return { plan, reserved, disputeId };
}

const disputeItem = (disputeId: string) =>
  `Dispute ${disputeId}: the bank took ₹6,000.00, but only ₹4,000.00 of the sale was left after its refunds and earlier losses. Ask Razorpay to return the other ₹2,000.00, with proof of the earlier refund or loss.`;

describe("a refund that went out after a loss took the rest of the sale is its own row on the Refunds list", () => {
  it("a ₹1,000 refund found at the gateway: the dispute's ₹2,000 row and one row with the gateway sentence, however often it is delivered", async () => {
    const { plan, disputeId } = await seedLateRefundCase(600_000);
    const { paymentIntent } = await prisma.payment.findUniqueOrThrow({
      where: { id: plan.paymentId },
      select: { paymentIntent: true },
    });
    const gatewayRefundId = `rfnd_dbtier_${randomUUID()}`;
    const deliver = () =>
      handleRefundCreated(
        gatewayRefundId,
        paymentIntent,
        100_000,
        "INR",
        "processed",
        plan.gatewayPaymentId,
      );

    await deliver();
    await deliver();

    expect(await listedFor(plan)).toEqual(
      [
        disputeItem(disputeId),
        `Gateway refund ${gatewayRefundId} on order ${paymentIntent} was not booked: the bank already took this payment back on a lost dispute, so the refund returned money twice. Ask Razorpay to reverse the refund or return the chargeback.`,
      ].sort(),
    );
  });

  it("our ₹1,000 refund confirmed after the loss: one more row naming ₹1,000.00, and a second confirmation adds none", async () => {
    const { plan, reserved, disputeId } = await seedLateRefundCase(
      600_000,
      100_000,
    );

    await settleReserved(plan, reserved!.id, 100_000, "SUCCEEDED");
    await settleReserved(plan, reserved!.id, 100_000, "SUCCEEDED");

    expect(await listedFor(plan)).toEqual(
      [
        disputeItem(disputeId),
        `Dispute ${disputeId}: ₹1,000.00 of refund ${reserved!.refundId} went out after the bank had already taken the rest of the sale, so the customer has that ₹1,000.00 twice. Ask Razorpay to return it, with proof of the refund and of the dispute.`,
      ].sort(),
    );
  });

  it("a refund only partly over what was left names only the excess", async () => {
    // ₹5,500 lost leaves ₹500 of the sale; the ₹1,000 refund then has ₹500 over it.
    const { plan, reserved, disputeId } = await seedLateRefundCase(
      550_000,
      100_000,
    );

    await settleReserved(plan, reserved!.id, 100_000, "SUCCEEDED");

    expect(await listedFor(plan)).toEqual([
      `Dispute ${disputeId}: ₹500.00 of refund ${reserved!.refundId} went out after the bank had already taken the rest of the sale, so the customer has that ₹500.00 twice. Ask Razorpay to return it, with proof of the refund and of the dispute.`,
    ]);
  });
});

/** The refund rows booked for a gateway refund id, as plain values. */
async function bookedRows(gatewayRefundId: string, extra?: { metadata: true }) {
  const rows = await prisma.refund.findMany({
    where: { refundId: gatewayRefundId },
    select: { amountPaise: true, status: true, metadata: true },
  });
  return rows.map((r) => ({
    amountPaise: Number(r.amountPaise),
    status: r.status,
    ...(extra?.metadata ? { metadata: r.metadata } : {}),
  }));
}

/** What a payment's operator rows say was taken twice, in total. */
const takenTwiceTotal = async (plan: SeededPlan) =>
  (await moneyBack(plan)).takenTwice.reduce<number>(
    (total, paise) => total + (paise ?? 0),
    0,
  );

/** An unknown gateway refund of `paise` delivered as Razorpay would, with the gateway's status. */
async function deliverGatewayRefund(
  plan: SeededPlan,
  gatewayRefundId: string,
  paise: number,
  status: "processed" | "pending" | "failed",
) {
  const { paymentIntent } = await prisma.payment.findUniqueOrThrow({
    where: { id: plan.paymentId },
    select: { paymentIntent: true },
  });
  await handleRefundCreated(
    gatewayRefundId,
    paymentIntent,
    paise,
    "INR",
    status,
    plan.gatewayPaymentId,
  );
}

/** The sale's Refunds-list items: what each asks Razorpay to return, by what it is for. */
async function recoveryItems(sale: SeededPlan) {
  const items = await prisma.systemEvent.findMany({
    where: { correlationId: { startsWith: DISPUTE_FIGURE_MISMATCH_PREFIX } },
    select: { context: true },
  });
  return items
    .map(
      (i) =>
        i.context as {
          paymentId?: string;
          takenTwicePaise?: number;
          overDeductedPaise?: number;
        },
    )
    .filter((c) => c.paymentId === sale.paymentId)
    .map((c) =>
      c.overDeductedPaise === undefined
        ? { takenTwicePaise: c.takenTwicePaise }
        : { overDeductedPaise: c.overDeductedPaise },
    )
    .sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
}

it.each<
  [
    string,
    number,
    {
      items: Awaited<ReturnType<typeof recoveryItems>>;
      reversedPaise: number;
      chargebackPaise: number;
    },
  ]
>([
  [
    "₹300 refunded first: the loss books its ₹600 and the ₹200 above it is one item",
    30_000,
    {
      items: [{ overDeductedPaise: 20_000 }],
      reversedPaise: 72_000,
      chargebackPaise: 60_000,
    },
  ],
  [
    "₹500 refunded first: the loss books the ₹500 the sale had left, and the ₹100 past the sale and the ₹200 above the dispute are one item each",
    50_000,
    {
      items: [{ overDeductedPaise: 20_000 }, { takenTwicePaise: 10_000 }],
      reversedPaise: 80_000,
      chargebackPaise: 50_000,
    },
  ],
])(
  "the bank takes ₹800 on a ₹600 dispute of a ₹1,000 sale, delivered twice: %s",
  async (_case, refundedPaise, after) => {
    const sale = await seedPlan(100_000, [
      {
        grossPaise: 100_000,
        feePaise: 20_000,
        sharePaise: 80_000,
        payout: null,
      },
    ]);
    await refundAtGateway(sale, refundedPaise);
    const disputeId = `disp_dbtier_${randomUUID()}`;
    await deliverOpened(disputeId, sale.gatewayPaymentId, 60_000);
    await deliverLost(disputeId, `evt_dbtier_${randomUUID()}`, 80_000);
    await deliverLost(disputeId, `evt_dbtier_${randomUUID()}`, 80_000);
    const row = await prisma.systemEvent.findFirstOrThrow({
      where: {
        correlationId: `${DISPUTE_FIGURE_MISMATCH_PREFIX}${sale.paymentId}:${disputeId}`,
      },
      select: { message: true },
    });
    expect(row.message).toBe(
      `Dispute ${disputeId}: Razorpay deducted ₹800.00 on a dispute for ₹600.00, ₹200.00 more than the dispute. Check it with Razorpay; on an international payment the difference can be the exchange rate.`,
    );
    expect(await listedFor(sale)).toContain(row.message);

    const earning = await prisma.expertEarnings.findFirstOrThrow({
      where: { paymentId: sale.paymentId },
      select: { refundedSharePaise: true },
    });
    expect({
      items: await recoveryItems(sale),
      reversedPaise: Number(earning.refundedSharePaise),
      chargebackPaise: (
        await prisma.ledgerTransaction.findFirstOrThrow({
          where: {
            paymentId: sale.paymentId,
            idempotencyKey: { startsWith: "chargeback:" },
          },
          select: {
            entries: {
              where: { account: { kind: "GATEWAY_CLEARING" } },
              select: { amountPaise: true },
            },
          },
        })
      ).entries.reduce((total, e) => total + Number(e.amountPaise), 0),
    }).toEqual(after);
  },
);

it("a loss an earlier runtime settled with no figure, replayed with ₹800 taken on its ₹600 dispute, lists the ₹200 above the dispute once", async () => {
  const sale = await seedPlan(100_000, [
    { grossPaise: 100_000, feePaise: 20_000, sharePaise: 80_000, payout: null },
  ]);
  const disputeId = `disp_dbtier_${randomUUID()}`;
  await deliverOpened(disputeId, sale.gatewayPaymentId, 60_000);
  // The earlier runtime moved the row to lost without a decision stamp or a figure.
  await prisma.dispute.update({
    where: { disputeId },
    data: { status: "LOST", decidedAt: null, deductedAmountPaise: null },
  });
  await deliverLost(disputeId, `evt_dbtier_${randomUUID()}`, 80_000);
  await deliverLost(disputeId, `evt_dbtier_${randomUUID()}`, 80_000);

  const rows = await prisma.systemEvent.findMany({
    where: {
      correlationId: `${DISPUTE_FIGURE_MISMATCH_PREFIX}${sale.paymentId}:${disputeId}`,
    },
    select: { context: true },
  });
  expect(
    rows.map(
      (r) => (r.context as { overDeductedPaise?: number }).overDeductedPaise,
    ),
  ).toEqual([20_000]);
});

describe("money taken twice is what settled refunds and losses took beyond the payment, listed once against the event that crossed the line", () => {
  it("a ₹4,000 refund found at the gateway after a ₹3,000 loss books the ₹3,000 the sale had left and lists only the ₹1,000 over it", async () => {
    const plan = await seedPlan(600_000, HALF_PAID_WEEKS);
    const { disputeId } = await loseDispute(plan, 300_000);
    const gatewayRefundId = `rfnd_dbtier_${randomUUID()}`;

    await deliverGatewayRefund(plan, gatewayRefundId, 400_000, "processed");
    await deliverGatewayRefund(plan, gatewayRefundId, 400_000, "processed");

    expect(await bookedRows(gatewayRefundId, { metadata: true })).toEqual([
      {
        amountPaise: 300_000,
        status: "SUCCEEDED",
        metadata: expect.objectContaining({ gatewayAmountPaise: 400_000 }),
      },
    ]);
    expect(await moneyBack(plan)).toMatchObject({
      earningsReversedPaise: 480_000,
      expertPayableDebitedPaise: 480_000,
      takenTwice: [100_000],
    });
    expect(await listedFor(plan)).toEqual([
      `Dispute ${disputeId}: ₹1,000.00 of refund ${gatewayRefundId} went out after the bank had already taken the rest of the sale, so the customer has that ₹1,000.00 twice. Ask Razorpay to return it, with proof of the refund and of the dispute.`,
    ]);
  });

  it("a gateway refund still pending after the whole sale was lost raises nothing, and its failure leaves nothing", async () => {
    const plan = await seedPlan(600_000, HALF_PAID_WEEKS);
    await loseDispute(plan, 600_000);
    const gatewayRefundId = `rfnd_dbtier_${randomUUID()}`;

    await deliverGatewayRefund(plan, gatewayRefundId, 100_000, "pending");
    await deliverGatewayRefund(plan, gatewayRefundId, 100_000, "failed");

    expect({
      rows: await prisma.refund.count({ where: { refundId: gatewayRefundId } }),
      takenTwice: await takenTwiceTotal(plan),
    }).toEqual({ rows: 0, takenTwice: 0 });
  });

  it("a refund found at the gateway after the whole sale was lost is listed once, even redelivered after a second loss", async () => {
    const plan = await seedPlan(600_000, HALF_PAID_WEEKS);
    await loseDispute(plan, 600_000);
    const gatewayRefundId = `rfnd_dbtier_${randomUUID()}`;
    await deliverGatewayRefund(plan, gatewayRefundId, 100_000, "processed");
    await loseDispute(plan, 100_000);

    await deliverGatewayRefund(plan, gatewayRefundId, 100_000, "processed");

    // ₹6,000 + ₹1,000 + ₹1,000 against a ₹6,000 sale: ₹2,000 taken twice, the refund's and the second loss's.
    expect(await takenTwiceTotal(plan)).toBe(200_000);
  });

  type Step =
    | { kind: "lost"; paise: number }
    | { kind: "confirmed"; refund: number }
    | { kind: "failed"; refund: number };
  const lose = (paise: number): Step => ({ kind: "lost", paise });
  const confirm = (refund: number): Step => ({ kind: "confirmed", refund });
  const fail = (refund: number): Step => ({ kind: "failed", refund });

  it.each<[string, number[], Step[], { takenTwice: number; earnings: number }]>(
    [
      [
        "two ₹3,000 refunds confirmed after a ₹3,000 loss",
        [300_000, 300_000],
        [lose(300_000), confirm(0), confirm(1)],
        { takenTwice: 300_000, earnings: 480_000 },
      ],
      [
        "two ₹3,000 refunds and a ₹3,000 loss, the second refund failing",
        [300_000, 300_000],
        [lose(300_000), confirm(0), fail(1)],
        { takenTwice: 0, earnings: 480_000 },
      ],
      [
        "₹2,000, ₹2,000 refunded, then ₹4,000 lost",
        [200_000, 200_000],
        [confirm(0), confirm(1), lose(400_000)],
        { takenTwice: 200_000, earnings: 480_000 },
      ],
      [
        "₹4,000 lost, then ₹2,000 and ₹2,000 refunded",
        [200_000, 200_000],
        [lose(400_000), confirm(0), confirm(1)],
        { takenTwice: 200_000, earnings: 480_000 },
      ],
      [
        "₹2,000 refunded, ₹4,000 lost, ₹2,000 refunded",
        [200_000, 200_000],
        [confirm(0), lose(400_000), confirm(1)],
        { takenTwice: 200_000, earnings: 480_000 },
      ],
      [
        "₹3,000 and ₹2,000 lost, then ₹2,000 refunded",
        [200_000],
        [lose(300_000), lose(200_000), confirm(0)],
        { takenTwice: 100_000, earnings: 480_000 },
      ],
      [
        "₹2,000 refunded, then ₹3,000 and ₹2,000 lost",
        [200_000],
        [confirm(0), lose(300_000), lose(200_000)],
        { takenTwice: 100_000, earnings: 480_000 },
      ],
      [
        "₹3,000 lost, ₹2,000 refunded, ₹2,000 lost",
        [200_000],
        [lose(300_000), confirm(0), lose(200_000)],
        { takenTwice: 100_000, earnings: 480_000 },
      ],
      [
        "a ₹3,000 refund pending at a ₹6,000 loss, then failed",
        [300_000],
        [lose(600_000), fail(0)],
        { takenTwice: 0, earnings: 480_000 },
      ],
    ],
  )(
    "%s: the rows sum to what was taken beyond the sale, and the sale is reversed once",
    async (_case, refunds, steps, expected) => {
      const plan = await seedPlan(600_000, HALF_PAID_WEEKS);
      const reserved = [];
      for (const paise of refunds)
        reserved.push(await reserveRefund(plan, paise));
      for (const step of steps) {
        if (step.kind === "lost") await loseDispute(plan, step.paise);
        else
          await settleReserved(
            plan,
            reserved[step.refund].id,
            refunds[step.refund],
            step.kind === "confirmed" ? "SUCCEEDED" : "FAILED",
          );
      }

      expect({
        takenTwice: await takenTwiceTotal(plan),
        earnings: (await moneyBack(plan)).earningsReversedPaise,
      }).toEqual(expected);
    },
  );
});

it("a ₹4,000 refund found at the gateway after a ₹3,000 loss is recorded though our ₹1,000 refund is still pending, and that refund later lands as taken twice", async () => {
  const plan = await seedPlan(600_000, HALF_PAID_WEEKS);
  const ours = await reserveRefund(plan, 100_000);
  await loseDispute(plan, 300_000);
  const gatewayRefundId = `rfnd_dbtier_${randomUUID()}`;

  await deliverGatewayRefund(plan, gatewayRefundId, 400_000, "processed");
  await settleReserved(plan, ours.id, 100_000, "SUCCEEDED");

  // ₹3,000 + ₹4,000 + ₹1,000 against a ₹6,000 sale: ₹2,000 taken twice, ₹1,000 by each refund.
  expect({
    booked: await bookedRows(gatewayRefundId),
    takenTwice: await takenTwiceTotal(plan),
    earnings: (await moneyBack(plan)).earningsReversedPaise,
  }).toEqual({
    booked: [{ amountPaise: 300_000, status: "SUCCEEDED" }],
    takenTwice: 200_000,
    earnings: 480_000,
  });
});

/** A ₹118 consultation (₹100 and ₹18 GST) captured with its booking journal; the expert's ₹80 share is unpaid. */
async function seedTaxedConsultation(): Promise<SeededPlan> {
  const host = await seedHost();
  const buyer = await seedConsultee();
  const startsAt = futureAt(5, 9);
  const booking = await seedOneToOne(
    "consultation",
    host,
    buyer,
    { startsAt, endsAt: new Date(startsAt.getTime() + HOUR_MS) },
    {
      status: "APPROVED",
      isTentative: false,
      payment: { status: "SUCCEEDED", expiresAt: null, amount: 11_800 },
    },
  );
  const gatewayPaymentId = `pay_dbtier_${randomUUID()}`;
  const payment = await prisma.payment.update({
    where: { id: booking.payment!.id },
    data: {
      gatewayPaymentId,
      originalAmountPaise: BigInt(10_000),
      taxAmountPaise: BigInt(1_800),
    },
    select: { id: true },
  });
  await postLedgerTxn(prisma, {
    idempotencyKey: `booking:${payment.id}`,
    kind: "BOOKING",
    paymentId: payment.id,
    postings: [
      {
        account: { kind: "GATEWAY_CLEARING" },
        direction: "DEBIT",
        amountPaise: 11_800,
      },
      {
        account: { kind: "PLATFORM_FEE" },
        direction: "CREDIT",
        amountPaise: 2_000,
      },
      {
        account: {
          kind: "EXPERT_PAYABLE",
          expertProfileId: host.expertProfileId,
        },
        direction: "CREDIT",
        amountPaise: 8_000,
      },
      {
        account: { kind: "GST_PAYABLE" },
        direction: "CREDIT",
        amountPaise: 1_800,
      },
    ],
  });
  await prisma.expertEarnings.create({
    data: {
      expertProfileId: host.expertProfileId,
      paymentId: payment.id,
      grossAmountPaise: BigInt(10_000),
      platformFeePaise: BigInt(2_000),
      expertSharePaise: BigInt(8_000),
      status: "PENDING",
    },
  });
  return {
    expertProfileId: host.expertProfileId,
    paymentId: payment.id,
    gatewayPaymentId,
    payoutIds: [],
  };
}

/** Each account's net debit across the payment's refund and chargeback journals. */
async function netByAccount(paymentId: string) {
  const entries = await prisma.ledgerEntry.findMany({
    where: {
      transaction: {
        paymentId,
        NOT: { idempotencyKey: { startsWith: "booking:" } },
      },
    },
    select: {
      direction: true,
      amountPaise: true,
      account: { select: { kind: true } },
    },
  });
  const net: Record<string, number> = {};
  for (const e of entries) {
    net[e.account.kind] =
      (net[e.account.kind] ?? 0) +
      (e.direction === "DEBIT" ? 1 : -1) * Number(e.amountPaise);
  }
  return net;
}

it.each<[string, MoneyBack[]]>([
  ["₹117.97 lost, then ₹0.03 refunded", [lost(11_797), refunded(3)]],
  ["₹0.03 refunded, then ₹117.97 lost", [refunded(3), lost(11_797)]],
])(
  "a ₹118 consultation with ₹18 GST reversed in full gives back exactly ₹18 of GST and ₹20 of fee: %s",
  async (_case, parts) => {
    const sale = await seedTaxedConsultation();
    for (const part of parts) await takeBack(sale, part);

    expect(await netByAccount(sale.paymentId)).toEqual({
      GATEWAY_CLEARING: -11_800,
      EXPERT_PAYABLE: 8_000,
      GST_PAYABLE: 1_800,
      PLATFORM_FEE: 2_000,
    });
  },
);
