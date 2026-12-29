/**
 * A payout we marked failed that the gateway later confirms, on real Postgres,
 * for both rails. The books take what was submitted (cash, TDS and the clawback
 * netted from it), once, however late the confirmation is and whatever the
 * released earnings were paid through meanwhile.
 */
import { describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import prisma from "../../../lib/prisma";
import { seedLearner, seedHost } from "./harness";

vi.mock("../../../lib/redis", async () => ({
  ...(await vi.importActual<typeof import("../../../lib/redis")>(
    "../../../lib/redis",
  )),
  acquireLock: vi.fn(async () => "tok"),
  releaseLock: vi.fn(async () => undefined),
  isMockRedis: vi.fn(() => false),
  checkRedisHealth: vi.fn(async () => true),
}));
vi.mock("../../../lib/observability/report", async () => ({
  ...(await vi.importActual<typeof import("../../../lib/observability/report")>(
    "../../../lib/observability/report",
  )),
  reportSentryMessage: vi.fn(),
}));

import { postLedgerTxn } from "../../../lib/payments/ledger/post";
import {
  outstandingClawbackPaise,
  recoverClawbackOnPayout,
  type ClawbackPayee,
} from "../../../lib/payments/payouts/clawback-recovery";
import { planExpertPayoutTds } from "../../../lib/payments/payouts/expert-tds";
import {
  handlePayoutWebhook,
  markExpertPayoutReversed,
} from "../../../lib/payments/payouts/payout-service";
import {
  markOrgPayoutCompleted,
  markOrgPayoutFailed,
  markOrgPayoutReversed,
} from "../../../lib/payments/payouts/org-payout-service";
import { getIndianFinancialYear } from "../../../lib/payments/tax/tds-service";

// ₹1,000 gross: ₹10 TDS and ₹200 of an earlier clawback, so ₹790 left the bank.
const GROSS = 100_000;
const TDS = 1_000;
const OWED = 20_000;
const CASH = GROSS - TDS - OWED;
const FY = getIndianFinancialYear();

async function seedPayment(userId: string) {
  return prisma.payment.create({
    data: {
      amountPaise: BigInt(GROSS),
      originalAmountPaise: BigInt(GROSS),
      paymentMethod: "CARD",
      paymentIntent: `order_dbtier_${randomUUID()}`,
      paymentGateway: "RAZORPAY",
      paymentStatus: "SUCCEEDED",
      userId,
      isMockPayment: true,
      legs: { create: [{ source: "CARD", amountPaise: BigInt(GROSS) }] },
      expiresAt: null,
    },
  });
}

/** The payee owes OWED from an earlier refund, and the payout nets it. */
async function owe(payee: ClawbackPayee, payoutId: string) {
  const expert = payee.rail === "EXPERT";
  const receivable = expert
    ? {
        kind: "EXPERT_RECEIVABLE" as const,
        expertProfileId: payee.expertProfileId,
      }
    : {
        kind: "ORG_RECEIVABLE" as const,
        organizationId: payee.organizationId,
      };
  const payable = expert
    ? {
        kind: "EXPERT_PAYABLE" as const,
        expertProfileId: payee.expertProfileId,
      }
    : { kind: "ORG_PAYABLE" as const, organizationId: payee.organizationId };
  await prisma.$transaction(async (tx) => {
    await postLedgerTxn(tx, {
      idempotencyKey: `clawback:refund_${randomUUID()}:earlier`,
      kind: expert ? "PAYOUT" : "ORG_PAYOUT",
      postings: [
        { account: receivable, direction: "DEBIT", amountPaise: OWED },
        { account: payable, direction: "CREDIT", amountPaise: OWED },
      ],
    });
    await recoverClawbackOnPayout(tx, {
      payee,
      payoutId,
      recoverablePaise: OWED,
    });
  });
  expect(await outstandingClawbackPaise(prisma, payee)).toBe(0);
}

/** Paise per account kind that one journal moved, debits positive. */
async function journal(idempotencyKey: string) {
  const entries = await prisma.ledgerEntry.findMany({
    where: { transaction: { idempotencyKey } },
    select: {
      direction: true,
      amountPaise: true,
      account: { select: { kind: true } },
    },
  });
  return Object.fromEntries(
    entries.map((e) => [
      e.account.kind,
      (e.direction === "DEBIT" ? 1 : -1) * Number(e.amountPaise),
    ]),
  );
}

describe("an expert payout", () => {
  async function submitted(over: { tdsCatchUpFy?: string } = {}) {
    const host = await seedHost();
    const buyer = await seedLearner();
    const payout = await prisma.expertPayout.create({
      data: {
        expertProfileId: host.expertProfileId,
        provider: "RAZORPAY",
        providerPayoutId: `pout_${randomUUID()}`,
        amountPaise: BigInt(GROSS),
        status: "PROCESSING",
        method: "BANK_TRANSFER",
        idempotencyKey: `payout_${randomUUID()}`,
        tdsAmountPaise: BigInt(TDS),
        netAmountPaise: BigInt(CASH),
        tdsRateAppliedBps: 100,
        tdsFinancialYear: FY,
        tdsDeductedAt: new Date(),
        ...over,
      },
    });
    const payment = await seedPayment(buyer.userId);
    const earning = await prisma.expertEarnings.create({
      data: {
        expertProfileId: host.expertProfileId,
        paymentId: payment.id,
        grossAmountPaise: BigInt(GROSS),
        platformFeePaise: BigInt(0),
        expertSharePaise: BigInt(GROSS),
        status: "BATCHED",
        payoutId: payout.id,
      },
    });
    const payee = {
      rail: "EXPERT" as const,
      expertProfileId: host.expertProfileId,
    };
    await owe(payee, payout.id);
    const gatewayId = payout.providerPayoutId as string;
    return { payout, earning, payee, gatewayId };
  }
  const fail = (gatewayId: string) =>
    handlePayoutWebhook("RAZORPAY", gatewayId, "FAILED", "bank refused");
  const confirm = (gatewayId: string) =>
    handlePayoutWebhook("RAZORPAY", gatewayId, "COMPLETED");
  const payoutOf = (id: string) =>
    prisma.expertPayout.findUniqueOrThrow({ where: { id } });

  it("books the cash, the TDS and the clawback it was submitted with, once", async () => {
    const { payout, earning, payee, gatewayId } = await submitted();

    await fail(gatewayId);
    expect(await outstandingClawbackPaise(prisma, payee)).toBe(OWED);
    await confirm(gatewayId);
    await confirm(gatewayId);

    expect(await payoutOf(payout.id)).toMatchObject({
      status: "COMPLETED",
      tdsAmountPaise: TDS,
      netAmountPaise: CASH,
    });
    expect(await journal(`payout:${payout.id}`)).toEqual({
      EXPERT_PAYABLE: GROSS - OWED,
      CASH: -CASH,
      TDS_PAYABLE: -TDS,
    });
    expect(await outstandingClawbackPaise(prisma, payee)).toBe(0);
    expect(
      await prisma.tDSRecord.findMany({ where: { payoutId: payout.id } }),
    ).toMatchObject([{ tdsAmountPaise: TDS, isReversal: false }]);
    expect(
      await prisma.expertEarnings.findUniqueOrThrow({
        where: { id: earning.id },
      }),
    ).toMatchObject({ status: "PAID", payoutId: payout.id });
  });

  it("reopens the clawback when the bank then returns the money", async () => {
    const { payout, payee, gatewayId } = await submitted();
    await fail(gatewayId);
    await confirm(gatewayId);

    await markExpertPayoutReversed(gatewayId, "account closed");

    expect(await journal(`payout-reversal:${payout.id}`)).toEqual({
      EXPERT_PAYABLE: -(GROSS - OWED),
      CASH: CASH,
      TDS_PAYABLE: TDS,
    });
    expect(await outstandingClawbackPaise(prisma, payee)).toBe(OWED);
  });

  it("lets the next payout compute its own TDS, and is still confirmed after that payout took the year's catch-up", async () => {
    const { payout, earning, payee, gatewayId } = await submitted({
      tdsCatchUpFy: FY,
    });
    await fail(gatewayId);

    // The failed payout's amounts are history: they neither reduce nor carry into the retry.
    const plan = await planExpertPayoutTds(prisma, {
      expertProfileId: payee.expertProfileId,
      payoutId: null,
      netSharePaise: GROSS,
      grossThisPayoutPaise: GROSS,
      capacityPaise: GROSS,
      financialYear: FY,
      cumulativeBeforePayout: 0,
      taxInfo: null,
      resolvedRate: { withPanRateBps: 100, noPanRateBps: 500 } as never,
      allowCatchUp: true,
    });
    const retry = await prisma.expertPayout.create({
      data: {
        expertProfileId: payee.expertProfileId,
        provider: "RAZORPAY",
        amountPaise: BigInt(GROSS),
        status: "PROCESSING",
        method: "BANK_TRANSFER",
        idempotencyKey: `payout_${randomUUID()}`,
        tdsAmountPaise: BigInt(plan.withholdPaise),
        tdsFinancialYear: FY,
        tdsCatchUpFy: FY,
      },
    });
    await prisma.expertEarnings.update({
      where: { id: earning.id },
      data: { status: "BATCHED", payoutId: retry.id },
    });

    await confirm(gatewayId);

    expect(await payoutOf(payout.id)).toMatchObject({
      status: "COMPLETED",
      tdsAmountPaise: TDS,
      tdsCatchUpFy: null,
    });
    // The same earning is in the retry, so the whole first payout is owed back.
    expect(await outstandingClawbackPaise(prisma, payee)).toBe(GROSS);
    expect(await payoutOf(retry.id)).toMatchObject({ tdsCatchUpFy: FY });
  });
});

describe("an organisation payout", () => {
  async function submitted() {
    const buyer = await seedLearner();
    const org = await prisma.organization.create({
      data: { name: "Host org", slug: `db-tier-${randomUUID()}` },
    });
    const payout = await prisma.organizationPayout.create({
      data: {
        organizationId: org.id,
        amountPaise: BigInt(CASH),
        netPayoutPaise: BigInt(GROSS),
        tdsAmountPaise: BigInt(TDS),
        tdsRateAppliedBps: 100,
        tdsFinancialYear: FY,
        tdsSectionApplied: "194O",
        tdsDeductedAt: new Date(),
        grossRevenuePaise: BigInt(GROSS),
        platformFeePaise: BigInt(0),
        status: "PROCESSING",
        paymentGateway: "RAZORPAY",
        gatewayPayoutId: `pout_${randomUUID()}`,
        periodStart: new Date(Date.now() - 86_400_000),
        periodEnd: new Date(),
      },
    });
    const payment = await seedPayment(buyer.userId);
    const earning = await prisma.organizationEarnings.create({
      data: {
        organizationId: org.id,
        paymentId: payment.id,
        grossAmountPaise: BigInt(GROSS),
        platformFeePaise: BigInt(0),
        orgSharePaise: BigInt(GROSS),
        expertSharePaise: BigInt(0),
        status: "BATCHED",
        holdUntilAt: new Date(Date.now() - 60_000),
        orgPayoutId: payout.id,
      },
    });
    const payee = { rail: "ORG" as const, organizationId: org.id };
    await owe(payee, payout.id);
    return { payout, earning, payee };
  }
  const earningOf = (id: string) =>
    prisma.organizationEarnings.findUniqueOrThrow({ where: { id } });

  it("books the cash, the TDS and the clawback it was submitted with, once", async () => {
    const { payout, earning, payee } = await submitted();

    await markOrgPayoutFailed(payout.id, "bank refused");
    expect(await earningOf(earning.id)).toMatchObject({
      status: "READY",
      orgPayoutId: null,
      releasedFromPayoutId: payout.id,
    });
    expect(await markOrgPayoutCompleted(payout.id)).toMatchObject({
      wasNoOp: false,
      status: "COMPLETED",
    });
    expect(await markOrgPayoutCompleted(payout.id)).toMatchObject({
      wasNoOp: true,
    });

    expect(await journal(`orgpayout:${payout.id}`)).toEqual({
      ORG_PAYABLE: GROSS - OWED,
      CASH: -CASH,
      TDS_PAYABLE: -TDS,
    });
    expect(await outstandingClawbackPaise(prisma, payee)).toBe(0);
    expect(
      await prisma.tDSRecord.findMany({ where: { orgPayoutId: payout.id } }),
    ).toMatchObject([{ tdsAmountPaise: TDS, isReversal: false }]);
    expect(await earningOf(earning.id)).toMatchObject({
      status: "PAID",
      orgPayoutId: payout.id,
    });

    await markOrgPayoutReversed(payout.id, "account closed");
    expect(await outstandingClawbackPaise(prisma, payee)).toBe(OWED);
  });

  it("keeps the operator event when every write after the commit fails", async () => {
    const { payout, payee } = await submitted();
    await markOrgPayoutFailed(payout.id, "bank refused");
    const afterCommit = vi
      .spyOn(prisma.systemEvent, "create")
      .mockRejectedValue(new Error("connection lost after commit"));

    try {
      await markOrgPayoutCompleted(payout.id);
    } finally {
      afterCommit.mockRestore();
    }

    expect(
      await prisma.systemEvent.findFirst({
        where: {
          organizationId: payee.organizationId,
          message: { startsWith: "PAYOUT_COMPLETED_AFTER_LOCAL_FAILED" },
        },
      }),
    ).toMatchObject({ severity: "ERROR" });
  });

  it("claws back what was sent twice when the earnings went into another payout", async () => {
    const { payout, earning, payee } = await submitted();
    await markOrgPayoutFailed(payout.id, "bank refused");
    await prisma.organizationEarnings.update({
      where: { id: earning.id },
      data: { status: "PAID" },
    });

    await markOrgPayoutCompleted(payout.id);

    // The whole payout went twice: its cash and the clawback it netted come back; its TDS is filed.
    expect(await outstandingClawbackPaise(prisma, payee)).toBe(GROSS - TDS);
    expect(
      await prisma.systemEvent.findFirst({
        where: {
          organizationId: payee.organizationId,
          message: { startsWith: "PAYOUT_COMPLETED_AFTER_LOCAL_FAILED" },
        },
      }),
    ).toMatchObject({ severity: "ERROR" });
  });
});
