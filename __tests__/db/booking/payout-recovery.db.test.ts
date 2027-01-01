/**
 * Payout recovery on real Postgres. A staged expert payout the gateway
 * never received is sent again in place and is parked for an operator at the
 * ceiling, who fails it or binds the gateway's payout id; a status read that proves nothing leaves the row and its
 * earnings where they are; an organisation payout follows the same retry and
 * ceiling; a payout the bank returns after it completed pauses the account it
 * was sent to and the next batch pays the expert's other account; and a
 * cancel leaves alone an open payout that was claimed before.
 */
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { randomUUID } from "node:crypto";
import prisma from "../../../lib/prisma";
import { seedLearner, seedHost } from "./harness";
import { backlogQueueItems } from "./harness-backlog";
import { openPayoutControlsForSuite } from "./harness-payout-controls";

vi.mock("../../../lib/redis", async () => ({
  ...(await vi.importActual<typeof import("../../../lib/redis")>(
    "../../../lib/redis",
  )),
  acquireLock: vi.fn(async () => "tok"),
  releaseLock: vi.fn(async () => undefined),
  isMockRedis: vi.fn(() => false),
  checkRedisHealth: vi.fn(async () => true),
}));
vi.mock("../../../lib/cron/with-cron-lock", async () => ({
  ...(await vi.importActual<typeof import("../../../lib/cron/with-cron-lock")>(
    "../../../lib/cron/with-cron-lock",
  )),
  withCronLock: (
    await vi.importActual<typeof import("../../fixtures/lock-mocks")>(
      "../../fixtures/lock-mocks",
    )
  ).runWithLease,
}));
vi.mock("../../../lib/feature-flags", async () => ({
  ...(await vi.importActual<typeof import("../../../lib/feature-flags")>(
    "../../../lib/feature-flags",
  )),
  ENABLE_LIVE_PAYOUTS: true,
}));
vi.mock("../../../lib/payments/payouts/balance-preflight", () => ({
  __esModule: true,
  assertPayoutBalance: vi.fn(async function () {
    return { ok: true };
  }),
}));
const listPayouts = vi.hoisted(() => vi.fn());
const createPayout = vi.hoisted(() => vi.fn());
const fetchPayout = vi.hoisted(() => vi.fn());
vi.mock("../../../lib/payments/payouts/razorpay-payouts", async () => ({
  ...(await vi.importActual<
    typeof import("../../../lib/payments/payouts/razorpay-payouts")
  >("../../../lib/payments/payouts/razorpay-payouts")),
  isRazorpayPayoutsConfigured: () => true,
  resolveRazorpayXCredentials: () => ({ keyId: "k", keySecret: "s" }),
  getRazorpayPayoutsService: () => ({
    listPayouts: (...a: unknown[]) => listPayouts(...a),
    createPayout: (...a: unknown[]) => createPayout(...a),
    fetchPayout: (...a: unknown[]) => fetchPayout(...a),
    determinePayoutMode: () => "IMPS",
    generateIdempotencyKey: (id: string) => `idem_${id}`,
  }),
}));

import { stampRefundOwed } from "../../../lib/payments/operations/refund-owed";
import {
  debitAccountFingerprint,
  RazorpayXHttpError,
} from "../../../lib/payments/payouts/razorpay-payouts";
import {
  approvePayout,
  createPayoutBatch,
  handlePayoutWebhook,
  markExpertPayoutReversed,
  processPayoutById,
  resolveParkedExpertPayout,
} from "../../../lib/payments/payouts/payout-service";
import {
  applyOrgGatewayStatus,
  createOrgPayoutBatch,
  getOrgPayoutEligibility,
  markOrgPayoutReversed,
  processOrgPayout,
  resolveParkedOrgPayout,
} from "../../../lib/payments/payouts/org-payout-service";
import { handleStuckPayouts } from "../../../scripts/payouts/handle-stuck-payouts";

const SHARE = 40_000;
const TWO_DAYS_MS = 2 * 24 * 60 * 60 * 1000;

/** Only this file's payouts get a gateway answer; any other stuck row in the shared database reads as a lookup error and is held. */
let mine: Set<string>;

let savedDebitAccount: string | undefined;
beforeAll(() => {
  process.env.ENABLE_LIVE_PAYOUTS = "true";
  // This file's staged payouts record the configured debit account at their first send.
  savedDebitAccount = process.env.RAZORPAYX_ACCOUNT_NUMBER;
  process.env.RAZORPAYX_ACCOUNT_NUMBER = "2323230011112222";
});
afterAll(() => {
  if (savedDebitAccount === undefined) {
    delete process.env.RAZORPAYX_ACCOUNT_NUMBER;
  } else {
    process.env.RAZORPAYX_ACCOUNT_NUMBER = savedDebitAccount;
  }
});
beforeEach(() => {
  vi.clearAllMocks();
  mine = new Set();
  listPayouts.mockImplementation(async (q: { referenceId: string }) => {
    if (!mine.has(q.referenceId)) throw new Error("not this suite's payout");
    return { entity: "collection", items: [] };
  });
});

openPayoutControlsForSuite();

async function seedPayee() {
  const host = await seedHost();
  const buyer = await seedLearner();
  const account = await prisma.payoutAccount.create({
    data: {
      expertProfileId: host.expertProfileId,
      provider: "RAZORPAY",
      accountType: "BANK_ACCOUNT",
      razorpayFundAccId: `fa_dbtier_${randomUUID()}`,
      isVerified: true,
      nameCheck: "MATCHED",
      isDefault: true,
    },
  });
  return { host, buyer, account };
}

async function seedCardPayment(userId: string) {
  return prisma.payment.create({
    data: {
      amountPaise: BigInt(50_000),
      originalAmountPaise: BigInt(50_000),
      paymentMethod: "CARD",
      paymentIntent: `order_dbtier_${randomUUID()}`,
      paymentGateway: "RAZORPAY",
      paymentStatus: "SUCCEEDED",
      userId,
      isMockPayment: true,
      legs: { create: [{ source: "CARD", amountPaise: BigInt(50_000) }] },
      expiresAt: null,
    },
  });
}

/** One READY earning of the expert on a fresh card payment. */
async function seedReadyEarning(expertProfileId: string, userId: string) {
  const payment = await seedCardPayment(userId);
  const row = await prisma.expertEarnings.create({
    data: {
      expertProfileId,
      paymentId: payment.id,
      grossAmountPaise: BigInt(50_000),
      platformFeePaise: BigInt(10_000),
      expertSharePaise: BigInt(SHARE),
      status: "READY",
      holdUntilAt: new Date(Date.now() - 60_000),
    },
  });
  return { paymentId: payment.id, earningId: row.id };
}

/** Batches the expert's READY earnings into one payout; a first payout waits for a person, who approves it. */
async function batch(expertProfileId: string) {
  const run = await createPayoutBatch([expertProfileId]);
  expect(run).toMatchObject({ minted: 1, failed: 0 });
  const minted = await prisma.expertPayout.findFirstOrThrow({
    where: { expertProfileId, batchId: run.batchId },
  });
  expect(minted).toMatchObject({
    status: "PENDING",
    holdGates: ["FIRST_PAYOUT"],
  });
  await approvePayout(minted.id, "admin_dbtier");
  return prisma.expertPayout.findUniqueOrThrow({ where: { id: minted.id } });
}

/** The payout as a first send left it two days ago: claimed, staged, its reply lost. */
async function stageStuck(
  payoutId: string,
  over: { retryCount?: number } = {},
) {
  mine.add(payoutId);
  const submittedAt = new Date(Date.now() - TWO_DAYS_MS);
  await prisma.expertPayout.update({
    where: { id: payoutId },
    data: {
      status: "PROCESSING",
      netAmountPaise: BigInt(SHARE),
      tdsAmountPaise: BigInt(0),
      tdsDeductedAt: submittedAt,
      debitAccountHash: debitAccountFingerprint(),
      failureReason:
        "Gateway outcome unknown; awaiting reconcile by reference id: HTTP 503",
      retryCount: over.retryCount ?? 0,
    },
  });
  // The first send recorded the fund account of the payout's account.
  await prisma.$executeRaw`UPDATE "ExpertPayout" p SET "sentFundAccountId" = a."razorpayFundAccId" FROM "PayoutAccount" a WHERE a.id = p."payoutAccountId" AND p.id = ${payoutId}`;
  // The account was last written before the first submission, and the row has sat a day past the stuck threshold.
  await prisma.$executeRaw`UPDATE "PayoutAccount" SET "updatedAt" = ${new Date(submittedAt.getTime() - TWO_DAYS_MS)} WHERE "expertProfileId" = (SELECT "expertProfileId" FROM "ExpertPayout" WHERE id = ${payoutId})`;
  await prisma.$executeRaw`UPDATE "ExpertPayout" SET "updatedAt" = ${submittedAt} WHERE id = ${payoutId}`;
}

const payoutOf = (id: string) =>
  prisma.expertPayout.findUniqueOrThrow({ where: { id } });
const earningOf = (id: string) =>
  prisma.expertEarnings.findUniqueOrThrow({ where: { id } });

it("a staged payout the gateway never received is sent again in place, with the staged amount under its own key", async () => {
  const { host, buyer } = await seedPayee();
  const earning = await seedReadyEarning(host.expertProfileId, buyer.userId);
  const payout = await batch(host.expertProfileId);
  await stageStuck(payout.id);
  createPayout.mockResolvedValue({ id: `pout_${randomUUID()}` });

  await handleStuckPayouts({ limit: 500 });

  expect(createPayout).toHaveBeenCalledTimes(1);
  expect(createPayout.mock.calls[0][0]).toMatchObject({
    amount: SHARE,
    referenceId: payout.id,
  });
  expect(await payoutOf(payout.id)).toMatchObject({
    status: "PROCESSING",
    retryCount: 1,
    netAmountPaise: SHARE,
  });
  expect((await payoutOf(payout.id)).providerPayoutId).not.toBeNull();
  expect(await earningOf(earning.earningId)).toMatchObject({
    status: "BATCHED",
    payoutId: payout.id,
  });
});

it("at the ceiling a confirmed none parks the payout for a person: nothing fails, nothing is released", async () => {
  const { host, buyer } = await seedPayee();
  const earning = await seedReadyEarning(host.expertProfileId, buyer.userId);
  const payout = await batch(host.expertProfileId);
  await stageStuck(payout.id, { retryCount: 2 });

  const run = await handleStuckPayouts({ limit: 500 });

  expect(createPayout).not.toHaveBeenCalled();
  expect(run.parked).toContain(payout.id);
  const parked = await payoutOf(payout.id);
  expect(parked).toMatchObject({ status: "PROCESSING", netAmountPaise: SHARE });
  expect(parked.needsReconciliationAt).toBeInstanceOf(Date);
  expect(parked.failureReason).toMatch(
    /^NEEDS_RECONCILIATION RETRY_CEILING.*HTTP 503/,
  );

  // A later run asks the gateway nothing about it and leaves the mark as it was.
  listPayouts.mockClear();
  await prisma.$executeRaw`UPDATE "ExpertPayout" SET "updatedAt" = ${new Date(Date.now() - TWO_DAYS_MS)} WHERE id = ${payout.id}`;
  await handleStuckPayouts({ limit: 500 });
  expect(listPayouts.mock.calls.map(([q]) => q.referenceId)).not.toContain(
    payout.id,
  );
  expect((await payoutOf(payout.id)).needsReconciliationAt).toEqual(
    parked.needsReconciliationAt,
  );
  expect(await earningOf(earning.earningId)).toMatchObject({
    status: "BATCHED",
    payoutId: payout.id,
  });

  // The stuck-work inbox tells it from one still on its way.
  const inbox = await backlogQueueItems("payoutsStuck");
  expect(inbox.find((row) => row.id === payout.id)?.state).toBe(
    "Expert payout, no clear answer from RazorpayX, waiting for a person",
  );

  // An operator who confirms nothing was paid fails it and returns the earnings.
  await resolveParkedExpertPayout(payout.id, {
    outcome: "NOT_PAID",
    reason: "RazorpayX statement shows no debit for this reference",
  });
  expect(await payoutOf(payout.id)).toMatchObject({
    status: "FAILED",
    netAmountPaise: SHARE,
    needsReconciliationAt: null,
  });
  expect(await earningOf(earning.earningId)).toMatchObject({
    status: "READY",
    payoutId: null,
    releasedFromPayoutId: payout.id,
  });
});

it("a gateway id the gateway does not know holds the payout and marks it for an operator, who fails it and returns the earnings", async () => {
  const { host, buyer } = await seedPayee();
  const earning = await seedReadyEarning(host.expertProfileId, buyer.userId);
  const payout = await batch(host.expertProfileId);
  await stageStuck(payout.id);
  const providerPayoutId = `pout_${randomUUID()}`;
  await prisma.expertPayout.update({
    where: { id: payout.id },
    data: { providerPayoutId },
  });
  await prisma.$executeRaw`UPDATE "ExpertPayout" SET "updatedAt" = ${new Date(Date.now() - TWO_DAYS_MS)} WHERE id = ${payout.id}`;
  fetchPayout.mockImplementation(async (id: string) => {
    if (id !== providerPayoutId) throw new Error("not this suite's payout");
    throw new RazorpayXHttpError(
      "The id provided does not exist",
      "BAD_REQUEST_ERROR",
      404,
    );
  });

  const run = await handleStuckPayouts({ limit: 500 });

  expect(run.held).toContain(payout.id);
  const held = await payoutOf(payout.id);
  expect(held).toMatchObject({ status: "PROCESSING", providerPayoutId });
  expect(held.needsReconciliationAt).toBeInstanceOf(Date);
  expect(held.failureReason).toMatch(
    /^NEEDS_RECONCILIATION UNKNOWN_GATEWAY_ID/,
  );
  expect(await earningOf(earning.earningId)).toMatchObject({
    status: "BATCHED",
    payoutId: payout.id,
  });

  // The gateway still does not know the id, so the operator's "not paid" is applied.
  await resolveParkedExpertPayout(payout.id, {
    outcome: "NOT_PAID",
    reason: "RazorpayX statement shows no debit for this reference",
  });
  expect(await payoutOf(payout.id)).toMatchObject({ status: "FAILED" });
  expect(await earningOf(earning.earningId)).toMatchObject({
    status: "READY",
    payoutId: null,
    releasedFromPayoutId: payout.id,
  });
});

it("a payout the bank returns after it completed freezes the account it was sent to; the next batch pays the expert's other account", async () => {
  const { host, buyer, account } = await seedPayee();
  await seedReadyEarning(host.expertProfileId, buyer.userId);
  const payout = await batch(host.expertProfileId);
  const providerPayoutId = `pout_${randomUUID()}`;
  await prisma.expertPayout.update({
    where: { id: payout.id },
    data: { status: "COMPLETED", providerPayoutId, processedAt: new Date() },
  });
  await prisma.expertEarnings.updateMany({
    where: { payoutId: payout.id },
    data: { status: "PAID", paidAt: new Date() },
  });
  expect(payout.payoutAccountId).toBe(account.id);

  const reversed = await markExpertPayoutReversed(
    providerPayoutId,
    "beneficiary account closed",
  );

  expect(reversed.wasNoOp).toBe(false);
  expect(
    await prisma.payoutAccount.findUniqueOrThrow({ where: { id: account.id } }),
  ).toMatchObject({ payoutsFrozenAt: expect.any(Date) });

  // The returned earning is READY again, and the frozen default account is skipped.
  const skipped = await createPayoutBatch([host.expertProfileId]);
  expect(skipped).toMatchObject({ minted: 0, failed: 0 });

  // The expert's other verified account, already past its cooling-off, becomes the default: it is paid.
  await prisma.payoutAccount.update({
    where: { id: account.id },
    data: { isDefault: false },
  });
  const other = await prisma.payoutAccount.create({
    data: {
      expertProfileId: host.expertProfileId,
      provider: "RAZORPAY",
      accountType: "BANK_ACCOUNT",
      razorpayFundAccId: `fa_dbtier_${randomUUID()}`,
      isVerified: true,
      nameCheck: "MATCHED",
      isDefault: true,
    },
  });
  const next = await batch(host.expertProfileId);
  expect(next).toMatchObject({ payoutAccountId: other.id, amountPaise: SHARE });
});

it("an approved payout whose account was submitted again since is not sent; its earnings return to the next batch", async () => {
  const { host, buyer, account } = await seedPayee();
  const earning = await seedReadyEarning(host.expertProfileId, buyer.userId);
  const payout = await batch(host.expertProfileId);
  expect(payout.status).toBe("APPROVED");
  await prisma.payoutAccount.update({
    where: { id: account.id },
    data: { payoutsAllowedFromAt: new Date(Date.now() + TWO_DAYS_MS) },
  });

  await processPayoutById(payout.id);

  expect(createPayout).not.toHaveBeenCalled();
  expect((await payoutOf(payout.id)).status).toBe("FAILED");
  expect(await earningOf(earning.earningId)).toMatchObject({
    status: "READY",
    payoutId: null,
  });
});

it("an owed refund leaves alone an open payout that was claimed before, with its earnings", async () => {
  const { host, buyer } = await seedPayee();
  const earning = await seedReadyEarning(host.expertProfileId, buyer.userId);
  const payout = await batch(host.expertProfileId);
  await prisma.expertPayout.update({
    where: { id: payout.id },
    data: { retryCount: 1 },
  });

  await prisma.$transaction((tx) =>
    stampRefundOwed(tx, {
      paymentId: earning.paymentId,
      amountPaise: 15_000,
      key: `dbtier-owed:${earning.paymentId}`,
      reason: "database tier",
    }),
  );

  expect(await payoutOf(payout.id)).toMatchObject({
    status: payout.status,
    retryCount: 1,
  });
  expect(await earningOf(earning.earningId)).toMatchObject({
    status: "BATCHED",
    payoutId: payout.id,
  });
});

describe("the organisation rail", () => {
  /** An organisation with a verified payout account and one claimed payout over one BATCHED earning. */
  async function seedOrgPayout(over: {
    status: "PROCESSING" | "COMPLETED";
    retryCount?: number;
  }) {
    const buyer = await seedLearner();
    const org = await prisma.organization.create({
      data: { name: "Host org", slug: `db-tier-${randomUUID()}` },
    });
    const submittedAt = new Date(Date.now() - TWO_DAYS_MS);
    const account = await prisma.organizationPayoutAccount.create({
      data: {
        organizationId: org.id,
        accountHolderName: "Host org",
        accountNumberLast4: "4321",
        bankName: "Test Bank",
        ifscCode: "TEST0000001",
        razorpayFundAccountId: `fa_dbtier_${randomUUID()}`,
        status: "VERIFIED",
        verifiedAt: new Date(submittedAt.getTime() - TWO_DAYS_MS),
      },
    });
    const payout = await prisma.organizationPayout.create({
      data: {
        organizationId: org.id,
        orgPayoutAccountId: account.id,
        amountPaise: BigInt(SHARE),
        netPayoutPaise: BigInt(SHARE),
        grossRevenuePaise: BigInt(50_000),
        platformFeePaise: BigInt(10_000),
        status: over.status,
        paymentGateway: "RAZORPAY",
        periodStart: new Date(submittedAt.getTime() - TWO_DAYS_MS),
        periodEnd: submittedAt,
        tdsDeductedAt: submittedAt,
        debitAccountHash: debitAccountFingerprint(),
        sentFundAccountId: account.razorpayFundAccountId,
        retryCount: over.retryCount ?? 0,
        failureReason:
          over.status === "PROCESSING"
            ? "Retry outcome unknown; awaiting reconcile by reference id: HTTP 503"
            : null,
        ...(over.status === "COMPLETED"
          ? { gatewayPayoutId: `pout_${randomUUID()}`, processedAt: new Date() }
          : {}),
      },
    });
    const payment = await seedCardPayment(buyer.userId);
    const earning = await prisma.organizationEarnings.create({
      data: {
        organizationId: org.id,
        paymentId: payment.id,
        grossAmountPaise: BigInt(50_000),
        platformFeePaise: BigInt(10_000),
        orgSharePaise: BigInt(SHARE),
        expertSharePaise: BigInt(0),
        status: over.status === "COMPLETED" ? "PAID" : "BATCHED",
        orgPayoutId: payout.id,
        holdUntilAt: null,
      },
    });
    mine.add(payout.id);
    await prisma.$executeRaw`UPDATE "OrganizationPayoutAccount" SET "updatedAt" = ${new Date(submittedAt.getTime() - TWO_DAYS_MS)} WHERE id = ${account.id}`;
    await prisma.$executeRaw`UPDATE "OrganizationPayout" SET "updatedAt" = ${submittedAt} WHERE id = ${payout.id}`;
    return { org, account, payout, earningId: earning.id };
  }
  const orgPayoutOf = (id: string) =>
    prisma.organizationPayout.findUniqueOrThrow({ where: { id } });
  const orgEarningOf = (id: string) =>
    prisma.organizationEarnings.findUniqueOrThrow({ where: { id } });

  it("a claimed payout the gateway never received is sent again in place and never returns to APPROVED", async () => {
    const { payout, earningId } = await seedOrgPayout({ status: "PROCESSING" });
    createPayout.mockResolvedValue({ id: `pout_${randomUUID()}` });

    await handleStuckPayouts({ limit: 500 });

    expect(createPayout).toHaveBeenCalledTimes(1);
    expect(createPayout.mock.calls[0][0]).toMatchObject({
      amount: SHARE,
      referenceId: payout.id,
    });
    expect(await orgPayoutOf(payout.id)).toMatchObject({
      status: "PROCESSING",
      retryCount: 1,
    });
    expect(await orgEarningOf(earningId)).toMatchObject({
      status: "BATCHED",
      orgPayoutId: payout.id,
    });
  });

  it("at the ceiling a confirmed none parks the payout; an operator who confirms it was paid binds the gateway id", async () => {
    const { account, payout, earningId } = await seedOrgPayout({
      status: "PROCESSING",
      retryCount: 2,
    });

    const run = await handleStuckPayouts({ limit: 500 });

    expect(createPayout).not.toHaveBeenCalled();
    expect(run.parked).toContain(payout.id);
    const parked = await orgPayoutOf(payout.id);
    expect(parked.status).toBe("PROCESSING");
    expect(parked.needsReconciliationAt).toBeInstanceOf(Date);
    expect(parked.failureReason).toMatch(
      /^NEEDS_RECONCILIATION RETRY_CEILING.*HTTP 503/,
    );
    expect(await orgEarningOf(earningId)).toMatchObject({
      status: "BATCHED",
      orgPayoutId: payout.id,
    });

    const gatewayPayoutId = `pout_${randomUUID()}`;
    // The gateway holds this payout under the id the operator gives: the amount sent, our reference, the first send's fund account.
    fetchPayout.mockImplementation(async (id: string) => {
      if (id !== gatewayPayoutId) throw new Error("not this suite's payout");
      return {
        id,
        status: "processing",
        amount: SHARE,
        currency: "INR",
        reference_id: payout.id,
        fund_account_id: account.razorpayFundAccountId,
      };
    });
    await resolveParkedOrgPayout(payout.id, {
      outcome: "PAID",
      gatewayPayoutId,
      reason: "RazorpayX statement shows the transfer under this id",
    });
    expect(await orgPayoutOf(payout.id)).toMatchObject({
      status: "PROCESSING",
      gatewayPayoutId,
      needsReconciliationAt: null,
    });
    expect(await orgEarningOf(earningId)).toMatchObject({
      status: "BATCHED",
      orgPayoutId: payout.id,
    });
  });

  it("a payout the bank returns after it completed suspends the account it was sent to, and the next batch refuses it", async () => {
    const { org, account, payout } = await seedOrgPayout({
      status: "COMPLETED",
    });

    const reversed = await markOrgPayoutReversed(
      payout.id,
      "beneficiary account closed",
    );

    expect(reversed).toMatchObject({ wasNoOp: false, status: "REVERSED" });
    expect(
      await prisma.organizationPayoutAccount.findUniqueOrThrow({
        where: { id: account.id },
      }),
    ).toMatchObject({ status: "SUSPENDED" });
    expect(await getOrgPayoutEligibility(org.id)).toMatchObject({
      eligible: false,
      payoutAccountStatus: "SUSPENDED",
    });
  });
});

/**
 * A first send paid at RazorpayX whose reply was lost: the account's metadata is
 * edited afterwards and the debit account rotated, so the payout is parked; an
 * operator holding the exact transfer binds it against the destination the
 * send recorded, not against the account row as it reads now.
 */
describe("the first send's destination is recorded on the payout", () => {
  const ROTATED_ACCOUNT = "2323230099998888";
  const lostReply = () =>
    createPayout.mockRejectedValueOnce(new Error("ETIMEDOUT"));
  /** A day passes, the account's metadata is edited and the debit account is rotated. */
  async function laterOnARotatedAccount(
    table: "ExpertPayout" | "OrganizationPayout",
    payoutId: string,
    editAccount: () => Promise<unknown>,
  ) {
    await editAccount();
    const dayAgo = new Date(Date.now() - TWO_DAYS_MS);
    if (table === "ExpertPayout") {
      await prisma.$executeRaw`UPDATE "ExpertPayout" SET "updatedAt" = ${dayAgo} WHERE id = ${payoutId}`;
    } else {
      await prisma.$executeRaw`UPDATE "OrganizationPayout" SET "updatedAt" = ${dayAgo} WHERE id = ${payoutId}`;
    }
    const configured = process.env.RAZORPAYX_ACCOUNT_NUMBER;
    process.env.RAZORPAYX_ACCOUNT_NUMBER = ROTATED_ACCOUNT;
    try {
      const run = await handleStuckPayouts({ limit: 500 });
      expect(run.parked).toContain(payoutId);
    } finally {
      process.env.RAZORPAYX_ACCOUNT_NUMBER = configured;
    }
  }
  const transfer = (
    payoutId: string,
    amount: number,
    fundAccountId: string | null,
  ) => {
    const gatewayPayoutId = `pout_${randomUUID()}`;
    fetchPayout.mockImplementation(async (id: string) => {
      if (id !== gatewayPayoutId) throw new Error("not this suite's payout");
      return {
        id,
        status: "processed",
        amount,
        currency: "INR",
        reference_id: payoutId,
        fund_account_id: fundAccountId,
      };
    });
    return gatewayPayoutId;
  };

  describe("the expert rail", () => {
    async function sentAndParked() {
      const { host, buyer, account } = await seedPayee();
      const earning = await seedReadyEarning(
        host.expertProfileId,
        buyer.userId,
      );
      const payout = await batch(host.expertProfileId);
      await prisma.expertPayout.update({
        where: { id: payout.id },
        data: { status: "APPROVED", approvedBy: "admin_dbtier" },
        select: { id: true },
      });
      mine.add(payout.id);
      lostReply();
      await processPayoutById(payout.id);
      const sent = await payoutOf(payout.id);
      expect(sent).toMatchObject({
        status: "PROCESSING",
        providerPayoutId: null,
        sentFundAccountId: account.razorpayFundAccId,
      });
      await laterOnARotatedAccount("ExpertPayout", payout.id, () =>
        prisma.payoutAccount.update({
          where: { id: account.id },
          data: { bankName: "Renamed branch" },
          select: { id: true },
        }),
      );
      expect((await payoutOf(payout.id)).needsReconciliationAt).toBeInstanceOf(
        Date,
      );
      return {
        account,
        earning,
        payoutId: payout.id,
        net: sent.netAmountPaise!,
      };
    }

    it("binds the transfer to the recorded destination and settles it normally", async () => {
      const s = await sentAndParked();
      const gatewayPayoutId = transfer(
        s.payoutId,
        s.net,
        s.account.razorpayFundAccId,
      );

      await resolveParkedExpertPayout(s.payoutId, {
        outcome: "PAID",
        gatewayPayoutId,
        reason: "RazorpayX shows the transfer under this reference",
      });
      await handlePayoutWebhook(
        "RAZORPAY",
        gatewayPayoutId,
        "COMPLETED",
        undefined,
        "UTR000111222",
      );

      expect(await payoutOf(s.payoutId)).toMatchObject({
        status: "COMPLETED",
        providerPayoutId: gatewayPayoutId,
        needsReconciliationAt: null,
      });
      expect(await earningOf(s.earning.earningId)).toMatchObject({
        status: "PAID",
        payoutId: s.payoutId,
      });
    });

    it("refuses a transfer to another destination, and a payout sent before the destination was recorded", async () => {
      const s = await sentAndParked();
      const elsewhere = transfer(s.payoutId, s.net, `fa_other_${randomUUID()}`);
      await expect(
        resolveParkedExpertPayout(s.payoutId, {
          outcome: "PAID",
          gatewayPayoutId: elsewhere,
          reason: "statement",
        }),
      ).rejects.toMatchObject({ code: "GATEWAY_PAYOUT_DESTINATION_MISMATCH" });

      await prisma.expertPayout.update({
        where: { id: s.payoutId },
        data: { sentFundAccountId: null },
        select: { id: true },
      });
      const original = transfer(s.payoutId, s.net, s.account.razorpayFundAccId);
      await expect(
        resolveParkedExpertPayout(s.payoutId, {
          outcome: "PAID",
          gatewayPayoutId: original,
          reason: "statement",
        }),
      ).rejects.toMatchObject({ code: "GATEWAY_PAYOUT_DESTINATION_UNKNOWN" });
      expect(await payoutOf(s.payoutId)).toMatchObject({
        status: "PROCESSING",
        providerPayoutId: null,
      });
    });
  });

  describe("the organisation rail", () => {
    async function sentAndParked() {
      const buyer = await seedLearner();
      const org = await prisma.organization.create({
        data: { name: "Host org", slug: `db-tier-${randomUUID()}` },
        select: { id: true },
      });
      const account = await prisma.organizationPayoutAccount.create({
        data: {
          organizationId: org.id,
          accountHolderName: "Host org",
          accountNumberLast4: "4321",
          bankName: "Test Bank",
          ifscCode: "TEST0000001",
          razorpayFundAccountId: `fa_dbtier_${randomUUID()}`,
          status: "VERIFIED",
          verifiedAt: new Date(Date.now() - 3 * TWO_DAYS_MS),
        },
        select: { id: true, razorpayFundAccountId: true },
      });
      await prisma.$executeRaw`UPDATE "OrganizationPayoutAccount" SET "updatedAt" = ${new Date(Date.now() - 3 * TWO_DAYS_MS)} WHERE id = ${account.id}`;
      const payment = await seedCardPayment(buyer.userId);
      const earning = await prisma.organizationEarnings.create({
        data: {
          organizationId: org.id,
          paymentId: payment.id,
          grossAmountPaise: BigInt(50_000),
          platformFeePaise: BigInt(10_000),
          orgSharePaise: BigInt(SHARE),
          expertSharePaise: BigInt(0),
          status: "READY",
          holdUntilAt: null,
        },
        select: { id: true },
      });
      const minted = await createOrgPayoutBatch(
        org.id,
        new Date(Date.now() - TWO_DAYS_MS),
        new Date(Date.now() + 60_000),
      );
      await prisma.organizationPayout.update({
        where: { id: minted.payoutId },
        data: {
          status: "APPROVED",
          approvedBy: "admin_dbtier",
          orgApprovedBy: "owner_dbtier",
        },
        select: { id: true },
      });
      mine.add(minted.payoutId);
      lostReply();
      await expect(processOrgPayout(minted.payoutId)).rejects.toThrow(
        "ETIMEDOUT",
      );
      const sent = await prisma.organizationPayout.findUniqueOrThrow({
        where: { id: minted.payoutId },
        select: {
          status: true,
          gatewayPayoutId: true,
          sentFundAccountId: true,
          amountPaise: true,
        },
      });
      expect(sent).toMatchObject({
        status: "PROCESSING",
        gatewayPayoutId: null,
        sentFundAccountId: account.razorpayFundAccountId,
      });
      await laterOnARotatedAccount("OrganizationPayout", minted.payoutId, () =>
        prisma.organizationPayoutAccount.update({
          where: { id: account.id },
          data: { bankName: "Renamed branch" },
          select: { id: true },
        }),
      );
      return {
        account,
        earningId: earning.id,
        payoutId: minted.payoutId,
        amount: sent.amountPaise,
      };
    }
    const orgPayout = (id: string) =>
      prisma.organizationPayout.findUniqueOrThrow({
        where: { id },
        select: {
          status: true,
          gatewayPayoutId: true,
          needsReconciliationAt: true,
        },
      });

    it("binds the transfer to the recorded destination and settles it normally", async () => {
      const s = await sentAndParked();
      const gatewayPayoutId = transfer(
        s.payoutId,
        s.amount,
        s.account.razorpayFundAccountId,
      );

      await resolveParkedOrgPayout(s.payoutId, {
        outcome: "PAID",
        gatewayPayoutId,
        reason: "RazorpayX shows the transfer under this reference",
      });
      await applyOrgGatewayStatus(s.payoutId, {
        kind: "COMPLETED",
        gatewayStatus: "processed",
        utr: "UTR000333444",
      });

      expect(await orgPayout(s.payoutId)).toMatchObject({
        status: "COMPLETED",
        gatewayPayoutId,
        needsReconciliationAt: null,
      });
      expect(
        await prisma.organizationEarnings.findUniqueOrThrow({
          where: { id: s.earningId },
          select: { status: true, orgPayoutId: true },
        }),
      ).toEqual({ status: "PAID", orgPayoutId: s.payoutId });
    });

    it("refuses a transfer to another destination, and a payout sent before the destination was recorded", async () => {
      const s = await sentAndParked();
      const elsewhere = transfer(
        s.payoutId,
        s.amount,
        `fa_other_${randomUUID()}`,
      );
      await expect(
        resolveParkedOrgPayout(s.payoutId, {
          outcome: "PAID",
          gatewayPayoutId: elsewhere,
          reason: "statement",
        }),
      ).rejects.toMatchObject({ code: "GATEWAY_PAYOUT_DESTINATION_MISMATCH" });

      await prisma.organizationPayout.update({
        where: { id: s.payoutId },
        data: { sentFundAccountId: null },
        select: { id: true },
      });
      const original = transfer(
        s.payoutId,
        s.amount,
        s.account.razorpayFundAccountId,
      );
      await expect(
        resolveParkedOrgPayout(s.payoutId, {
          outcome: "PAID",
          gatewayPayoutId: original,
          reason: "statement",
        }),
      ).rejects.toMatchObject({ code: "GATEWAY_PAYOUT_DESTINATION_UNKNOWN" });
      expect(await orgPayout(s.payoutId)).toMatchObject({
        status: "PROCESSING",
        gatewayPayoutId: null,
      });
    });
  });
});
