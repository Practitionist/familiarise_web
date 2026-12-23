/**
 * A member overage still unpaid stops an already-batched payout on real
 * Postgres. A wallet-funded parent's ₹2,000 overage had FAILED, so ₹9,000 of
 * its earnings were batched; the member's retry (the real order route, FAILED
 * to PENDING with the base carved back out of the wallet leg) then keeps the
 * payout from being sent, at the claim, between the claim and the send, and
 * between the send's last gate read and its write, on both rails. Collecting
 * the overage lets the same payout go, once.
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
import { NextRequest } from "next/server";
import prisma from "../../../lib/prisma";
import { seedConsultee, seedHost } from "./harness";
import { openPayoutControlsForSuite } from "./harness-payout-controls";
import { seedLicensedMember } from "./harness-overage";

let mockUserId = vi.hoisted(() => "");
vi.mock("../../../lib/auth-helpers", async () => ({
  ...(await vi.importActual<typeof import("../../../lib/auth-helpers")>(
    "../../../lib/auth-helpers",
  )),
  requireApiAuth: async () => ({ session: { user: { id: mockUserId } } }),
}));
vi.mock("../../../lib/payments/core/razorpay", async () => ({
  ...(await vi.importActual<
    typeof import("../../../lib/payments/core/razorpay")
  >("../../../lib/payments/core/razorpay")),
  getRazorpayClient: () => null,
  createRazorpayOrder: async (o: { amount: number; currency: string }) => ({
    id: `order_dbtier_${(await vi.importActual<typeof import("node:crypto")>("node:crypto")).randomUUID()}`,
    amount: o.amount,
    currency: o.currency,
  }),
}));
/** Runs once, right after the next serializable transaction commits: the claim on either rail. */
let mockAfterClaim: (() => Promise<void>) | null = vi.hoisted(() => null);
vi.mock("../../../lib/db/serializable-retry", async () => {
  const actual = await vi.importActual<
    typeof import("../../../lib/db/serializable-retry")
  >("../../../lib/db/serializable-retry");
  return {
    ...actual,
    withSerializableRetry: async (
      ...a: Parameters<typeof actual.withSerializableRetry>
    ) => {
      const out = await actual.withSerializableRetry(...a);
      const hook = mockAfterClaim;
      mockAfterClaim = null;
      if (hook) await hook();
      return out;
    },
  };
});
/** Runs once, right after the `left`-th send-gate read from now returns: the pause before the write that read authorises. */
let mockAfterGate: { left: number; run: () => Promise<void> } | null =
  vi.hoisted(() => null);
let gateReads = vi.hoisted(() => 0);
vi.mock("../../../lib/payments/payouts/shared-lifecycle", async () => {
  const actual = await vi.importActual<
    typeof import("../../../lib/payments/payouts/shared-lifecycle")
  >("../../../lib/payments/payouts/shared-lifecycle");
  return {
    ...actual,
    decidePayoutSend: async (
      ...a: Parameters<typeof actual.decidePayoutSend>
    ) => {
      const verdict = await actual.decidePayoutSend(...a);
      gateReads += 1;
      const hook = mockAfterGate;
      if (hook && --hook.left === 0) {
        mockAfterGate = null;
        await hook.run();
      }
      return verdict;
    },
  };
});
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
    await vi.importActual<typeof import("../../fixtures/lock-mocks.vt")>(
      "../../fixtures/lock-mocks.vt",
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
vi.mock("../../../lib/payments/payouts/razorpay-payouts", async () => ({
  ...(await vi.importActual<
    typeof import("../../../lib/payments/payouts/razorpay-payouts")
  >("../../../lib/payments/payouts/razorpay-payouts")),
  isRazorpayPayoutsConfigured: () => true,
  resolveRazorpayXCredentials: () => ({ keyId: "k", keySecret: "s" }),
  getRazorpayPayoutsService: () => ({
    listPayouts: (...a: unknown[]) => listPayouts(...a),
    createPayout: (...a: unknown[]) => createPayout(...a),
    fetchPayout: async () => {
      throw new Error("not read in this suite");
    },
    determinePayoutMode: () => "IMPS",
    generateIdempotencyKey: (id: string) => `idem_${id}`,
  }),
}));

import { POST as retryOverage } from "../../../app/api/overage/[overageEventId]/order/route";
import { transitionOverage } from "../../../lib/payments/billing/overage-transitions";
import {
  createPayoutBatch,
  processPayoutById,
} from "../../../lib/payments/payouts/payout-service";
import {
  createOrgPayoutBatch,
  processOrgPayout,
} from "../../../lib/payments/payouts/org-payout-service";
import { handleStuckPayouts } from "../../../scripts/payouts/handle-stuck-payouts";

const DAY_MS = 24 * 60 * 60 * 1000;
/** A ₹10,000 booking the sponsor's wallet paid; ₹9,000 of it is the earning batched. */
const PRICE = 1_000_000;
const SHARE = 900_000;
/** The member's ₹2,000 overage: a ₹1,600 base carved off the parent, a ₹339 surcharge and its GST. */
const BASE = 160_000;

let mine: Set<string>;
let savedDebitAccount: string | undefined;
openPayoutControlsForSuite();
beforeAll(() => {
  process.env.ENABLE_LIVE_PAYOUTS = "true";
  // The first sends here record this debit account, so the stuck-payout job may look them up.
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
  mockAfterClaim = null;
  mockAfterGate = null;
  gateReads = 0;
  mine = new Set();
  listPayouts.mockImplementation(async (q: { referenceId: string }) => {
    if (!mine.has(q.referenceId)) throw new Error("not this suite's payout");
    return { entity: "collection", items: [] };
  });
  createPayout.mockImplementation(async function () {
    return {
      id: `pout_${randomUUID()}`,
      status: "queued",
    };
  });
});

/**
 * A wallet-funded parent whose member overage FAILED: the abandon restored the
 * base onto the WALLET leg, so nothing is owed and its earnings may batch.
 */
async function seedParentWithFailedOverage(buyerUserId: string) {
  const sponsor = await prisma.organization.create({
    data: { name: "Sponsor", slug: `sponsor-${randomUUID()}` },
    select: { id: true },
  });
  const parent = await prisma.payment.create({
    data: {
      amountPaise: BigInt(PRICE),
      originalAmountPaise: BigInt(PRICE),
      paymentMethod: "NONE",
      paymentIntent: `wallet_dbtier_${randomUUID()}`,
      paymentGateway: "RAZORPAY",
      paymentStatus: "SUCCEEDED",
      userId: buyerUserId,
      organizationId: sponsor.id,
      isMockPayment: true,
      legs: { create: [{ source: "WALLET", amountPaise: BigInt(PRICE) }] },
      expiresAt: null,
    },
    select: { id: true },
  });
  const { assignmentId } = await seedLicensedMember(buyerUserId, 0);
  const utilization = await prisma.bookingUtilization.create({
    data: {
      programAssignmentId: assignmentId,
      paymentId: parent.id,
      priceAtBookingPaise: PRICE,
      wasOverage: true,
    },
    select: { id: true },
  });
  const side = await prisma.payment.create({
    data: {
      amountPaise: BigInt(200_000),
      originalAmountPaise: BigInt(193_898),
      taxAmountPaise: BigInt(6_102),
      paymentMethod: "CARD",
      paymentIntent: `overage:${parent.id}`,
      paymentGateway: "RAZORPAY",
      paymentStatus: "FAILED",
      userId: buyerUserId,
      parentPaymentId: parent.id,
      legs: { create: { source: "CARD", amountPaise: BigInt(200_000) } },
    },
    select: { id: true },
  });
  const overage = await prisma.overageEvent.create({
    data: {
      programAssignmentId: assignmentId,
      bookingUtilizationId: utilization.id,
      overageBehavior: "CHARGE_MEMBER",
      basePaise: BigInt(BASE),
      surchargePaise: BigInt(33_898),
      marginalPaise: BigInt(200_000),
      chargeStatus: "FAILED",
      paymentId: side.id,
    },
    select: { id: true },
  });
  return { parentId: parent.id, sideId: side.id, overageId: overage.id };
}

type Overage = Awaited<ReturnType<typeof seedParentWithFailedOverage>>;

/** The member's retry through the real order route: FAILED to PENDING, the base carved back out. */
async function memberRetries(o: Overage, buyerUserId: string) {
  mockUserId = buyerUserId;
  const res = await retryOverage(
    new NextRequest(`https://x.test/api/overage/${o.overageId}/order`, {
      method: "POST",
    }),
    { params: Promise.resolve({ overageEventId: o.overageId }) },
  );
  expect(res.status).toBe(200);
  const event = await prisma.overageEvent.findUniqueOrThrow({
    where: { id: o.overageId },
    select: { chargeStatus: true },
  });
  expect(event.chargeStatus).toBe("PENDING");
  const leg = await prisma.paymentLeg.findUniqueOrThrow({
    where: { paymentId_source: { paymentId: o.parentId, source: "WALLET" } },
    select: { amountPaise: true },
  });
  expect(leg.amountPaise).toBe(PRICE - BASE);
}

/** What a send asked the gateway for: the same four on a re-send of the same payout. */
function sentBody(call: number) {
  const b = createPayout.mock.calls[call][0] as Record<string, unknown>;
  return {
    referenceId: b.referenceId,
    amount: b.amount,
    fundAccountId: b.fundAccountId,
    idempotencyKey: b.idempotencyKey,
  };
}

/** The member pays: the side payment captures and the overage is charged. */
async function memberPays(o: Overage) {
  await prisma.payment.update({
    where: { id: o.sideId },
    data: { paymentStatus: "SUCCEEDED" },
    select: { id: true },
  });
  expect(
    await transitionOverage(prisma, { id: o.overageId }, "CHARGED", {
      settledAt: new Date(),
    }),
  ).toBe(1);
}

/**
 * The first send is lost on the wire; the stuck-payout job then finds nothing
 * under the reference and sends in place, and `run` commits in the pause after
 * that re-send's gate read.
 */
async function loseFirstSendThenRetryInPlace(
  payoutId: string,
  table: "ExpertPayout" | "OrganizationPayout",
  firstSend: () => Promise<unknown>,
  run: () => Promise<void>,
) {
  createPayout.mockRejectedValueOnce(new Error("socket hang up"));
  await firstSend().catch(() => undefined);
  expect(createPayout).toHaveBeenCalledTimes(1);
  await prisma.$executeRawUnsafe(
    `UPDATE "${table}" SET "updatedAt" = $1 WHERE id = $2`,
    new Date(Date.now() - 2 * DAY_MS),
    payoutId,
  );
  let armed = true;
  listPayouts.mockImplementation(async (q: { referenceId: string }) => {
    if (!mine.has(q.referenceId)) throw new Error("not this suite's payout");
    if (q.referenceId === payoutId && armed) {
      armed = false;
      mockAfterGate = { left: 1, run };
    }
    return { entity: "collection", items: [] };
  });
  await handleStuckPayouts({ limit: 500 });
  expect(armed).toBe(false);
  expect(mockAfterGate).toBeNull();
}

describe("the consultant rail", () => {
  async function seedBatched() {
    const host = await seedHost();
    const buyer = await seedConsultee();
    await prisma.payoutAccount.create({
      data: {
        expertProfileId: host.expertProfileId,
        provider: "RAZORPAY",
        accountType: "BANK_ACCOUNT",
        razorpayFundAccId: `fa_dbtier_${randomUUID()}`,
        isVerified: true,
        nameCheck: "MATCHED",
        isDefault: true,
      },
      select: { id: true },
    });
    const overage = await seedParentWithFailedOverage(buyer.userId);
    const earning = await prisma.expertEarnings.create({
      data: {
        expertProfileId: host.expertProfileId,
        paymentId: overage.parentId,
        grossAmountPaise: BigInt(PRICE),
        platformFeePaise: BigInt(PRICE - SHARE),
        expertSharePaise: BigInt(SHARE),
        status: "READY",
        holdUntilAt: new Date(Date.now() - 60_000),
      },
      select: { id: true },
    });
    const run = await createPayoutBatch([host.expertProfileId]);
    expect(run).toMatchObject({ minted: 1, failed: 0 });
    const payout = await prisma.expertPayout.findFirstOrThrow({
      where: { expertProfileId: host.expertProfileId },
      select: { id: true, amountPaise: true },
    });
    expect(payout.amountPaise).toBe(SHARE);
    await prisma.expertPayout.update({
      where: { id: payout.id },
      data: { status: "APPROVED", approvedBy: "admin_dbtier" },
      select: { id: true },
    });
    mine.add(payout.id);
    return { buyer, overage, payoutId: payout.id, earningId: earning.id };
  }
  const payoutOf = (id: string) =>
    prisma.expertPayout.findUniqueOrThrow({
      where: { id },
      select: { status: true, netAmountPaise: true, providerPayoutId: true },
    });
  const linked = async (earningId: string, payoutId: string) =>
    expect(
      await prisma.expertEarnings.findUniqueOrThrow({
        where: { id: earningId },
        select: { status: true, payoutId: true },
      }),
    ).toEqual({ status: "BATCHED", payoutId });

  it("a retry after the batch holds the payout at its claim until the member pays, then the same payout is sent", async () => {
    const s = await seedBatched();
    await memberRetries(s.overage, s.buyer.userId);

    await processPayoutById(s.payoutId);

    expect(createPayout).not.toHaveBeenCalled();
    expect((await payoutOf(s.payoutId)).status).toBe("APPROVED");
    await linked(s.earningId, s.payoutId);

    await memberPays(s.overage);
    await processPayoutById(s.payoutId);

    expect(createPayout).toHaveBeenCalledTimes(1);
    expect(createPayout.mock.calls[0][0]).toMatchObject({
      referenceId: s.payoutId,
    });
    expect((await payoutOf(s.payoutId)).status).toBe("PROCESSING");
  });

  it("a retry that commits between the claim and the staging stops the send; once paid, the same payout goes", async () => {
    const s = await seedBatched();
    mockAfterClaim = () => memberRetries(s.overage, s.buyer.userId);

    await processPayoutById(s.payoutId);

    expect(mockAfterClaim).toBeNull();
    expect(createPayout).not.toHaveBeenCalled();
    // Held with nothing staged or sent, it waits APPROVED with its earnings for the next run.
    expect(await payoutOf(s.payoutId)).toMatchObject({
      status: "APPROVED",
      netAmountPaise: null,
      providerPayoutId: null,
    });
    await linked(s.earningId, s.payoutId);

    await memberPays(s.overage);
    await processPayoutById(s.payoutId);

    expect(createPayout).toHaveBeenCalledTimes(1);
    expect(createPayout.mock.calls[0][0]).toMatchObject({
      referenceId: s.payoutId,
    });
  });

  it("a retry that commits between the staging's gate read and its write stops the send; once paid, the same payout goes once", async () => {
    const s = await seedBatched();
    // The second gate read is the staging transaction's, after the claim's.
    mockAfterGate = {
      left: 2,
      run: () => memberRetries(s.overage, s.buyer.userId),
    };

    await processPayoutById(s.payoutId);

    expect(mockAfterGate).toBeNull();
    expect(createPayout).not.toHaveBeenCalled();
    expect(
      await prisma.expertPayout.findUniqueOrThrow({
        where: { id: s.payoutId },
        select: {
          status: true,
          tdsDeductedAt: true,
          netAmountPaise: true,
          sentFundAccountId: true,
          providerPayoutId: true,
        },
      }),
    ).toMatchObject({
      status: "APPROVED",
      tdsDeductedAt: null,
      netAmountPaise: null,
      sentFundAccountId: null,
      providerPayoutId: null,
    });
    await linked(s.earningId, s.payoutId);

    await memberPays(s.overage);
    await processPayoutById(s.payoutId);
    await processPayoutById(s.payoutId);

    expect(createPayout).toHaveBeenCalledTimes(1);
    expect(createPayout.mock.calls[0][0]).toMatchObject({
      referenceId: s.payoutId,
    });
  });

  it("a retry that commits during a re-send's transaction stops the re-send; once paid, the same body goes again", async () => {
    const s = await seedBatched();
    await loseFirstSendThenRetryInPlace(
      s.payoutId,
      "ExpertPayout",
      () => processPayoutById(s.payoutId),
      () => memberRetries(s.overage, s.buyer.userId),
    );

    expect(createPayout).toHaveBeenCalledTimes(1);
    expect(
      await prisma.expertPayout.findUniqueOrThrow({
        where: { id: s.payoutId },
        select: { status: true, providerPayoutId: true, retryCount: true },
      }),
    ).toMatchObject({
      status: "PROCESSING",
      providerPayoutId: null,
      retryCount: 0,
    });
    await linked(s.earningId, s.payoutId);

    await memberPays(s.overage);
    await prisma.$executeRaw`UPDATE "ExpertPayout" SET "updatedAt" = ${new Date(Date.now() - 2 * DAY_MS)} WHERE id = ${s.payoutId}`;
    await handleStuckPayouts({ limit: 500 });

    expect(createPayout).toHaveBeenCalledTimes(2);
    expect(sentBody(1)).toEqual(sentBody(0));
  });
});

describe("the organisation rail", () => {
  async function seedBatched() {
    const buyer = await seedConsultee();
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
        verifiedAt: new Date(Date.now() - 3 * DAY_MS),
      },
      select: { id: true },
    });
    await prisma.$executeRaw`UPDATE "OrganizationPayoutAccount" SET "updatedAt" = ${new Date(Date.now() - 3 * DAY_MS)} WHERE id = ${account.id}`;
    const overage = await seedParentWithFailedOverage(buyer.userId);
    const earning = await prisma.organizationEarnings.create({
      data: {
        organizationId: org.id,
        paymentId: overage.parentId,
        grossAmountPaise: BigInt(PRICE),
        platformFeePaise: BigInt(PRICE - SHARE),
        orgSharePaise: BigInt(SHARE),
        expertSharePaise: BigInt(0),
        status: "READY",
        holdUntilAt: null,
      },
      select: { id: true },
    });
    const batch = await createOrgPayoutBatch(
      org.id,
      new Date(Date.now() - DAY_MS),
      new Date(Date.now() + 60_000),
    );
    await prisma.organizationPayout.update({
      where: { id: batch.payoutId },
      data: {
        status: "APPROVED",
        approvedBy: "admin_dbtier",
        orgApprovedBy: "owner_dbtier",
      },
      select: { id: true },
    });
    mine.add(batch.payoutId);
    return { buyer, overage, payoutId: batch.payoutId, earningId: earning.id };
  }
  const payoutOf = (id: string) =>
    prisma.organizationPayout.findUniqueOrThrow({
      where: { id },
      select: { status: true, gatewayPayoutId: true },
    });
  const linked = async (earningId: string, payoutId: string) =>
    expect(
      await prisma.organizationEarnings.findUniqueOrThrow({
        where: { id: earningId },
        select: { status: true, orgPayoutId: true },
      }),
    ).toEqual({ status: "BATCHED", orgPayoutId: payoutId });

  it("a retry after the batch holds the payout at its claim until the member pays, then the same payout is sent", async () => {
    const s = await seedBatched();
    await memberRetries(s.overage, s.buyer.userId);

    await processOrgPayout(s.payoutId);

    expect(createPayout).not.toHaveBeenCalled();
    expect((await payoutOf(s.payoutId)).status).toBe("APPROVED");
    await linked(s.earningId, s.payoutId);

    await memberPays(s.overage);
    await processOrgPayout(s.payoutId);

    expect(createPayout).toHaveBeenCalledTimes(1);
    expect(createPayout.mock.calls[0][0]).toMatchObject({
      referenceId: s.payoutId,
    });
    expect((await payoutOf(s.payoutId)).status).toBe("PROCESSING");
  });

  it("a retry that commits between the claim and the send stops it; once paid, the stuck-payout job sends the same payout", async () => {
    const s = await seedBatched();
    mockAfterClaim = () => memberRetries(s.overage, s.buyer.userId);

    await processOrgPayout(s.payoutId);

    expect(mockAfterClaim).toBeNull();
    expect(createPayout).not.toHaveBeenCalled();
    expect(await payoutOf(s.payoutId)).toMatchObject({
      status: "PROCESSING",
      gatewayPayoutId: null,
    });
    await linked(s.earningId, s.payoutId);

    await memberPays(s.overage);
    await prisma.$executeRaw`UPDATE "OrganizationPayout" SET "updatedAt" = ${new Date(Date.now() - 2 * DAY_MS)} WHERE id = ${s.payoutId}`;
    await handleStuckPayouts({ limit: 500 });

    expect(createPayout).toHaveBeenCalledTimes(1);
    expect(createPayout.mock.calls[0][0]).toMatchObject({
      referenceId: s.payoutId,
    });
    await linked(s.earningId, s.payoutId);
  });

  it("a retry that commits between the send's gate read and its first-send date stops the send; once paid, the same payout goes once", async () => {
    const s = await seedBatched();
    // The second gate read is the send's, after the claim's.
    mockAfterGate = {
      left: 2,
      run: () => memberRetries(s.overage, s.buyer.userId),
    };

    const out = await processOrgPayout(s.payoutId);

    expect(mockAfterGate).toBeNull();
    expect(createPayout).not.toHaveBeenCalled();
    expect(out).toMatchObject({
      status: "PROCESSING",
      submittedToGateway: false,
      claimed: true,
      heldAtSend: expect.stringContaining("member overage"),
    });
    expect(
      await prisma.organizationPayout.findUniqueOrThrow({
        where: { id: s.payoutId },
        select: {
          status: true,
          gatewayPayoutId: true,
          tdsDeductedAt: true,
          needsReconciliationAt: true,
        },
      }),
    ).toEqual({
      status: "PROCESSING",
      gatewayPayoutId: null,
      tdsDeductedAt: null,
      needsReconciliationAt: null,
    });
    await linked(s.earningId, s.payoutId);

    await memberPays(s.overage);
    await prisma.$executeRaw`UPDATE "OrganizationPayout" SET "updatedAt" = ${new Date(Date.now() - 2 * DAY_MS)} WHERE id = ${s.payoutId}`;
    await handleStuckPayouts({ limit: 500 });
    await processOrgPayout(s.payoutId);

    expect(createPayout).toHaveBeenCalledTimes(1);
    expect(createPayout.mock.calls[0][0]).toMatchObject({
      referenceId: s.payoutId,
    });
    await linked(s.earningId, s.payoutId);
  });

  it("a retry that commits during a re-send's transaction stops the re-send; once paid, the same body goes again", async () => {
    const s = await seedBatched();
    await loseFirstSendThenRetryInPlace(
      s.payoutId,
      "OrganizationPayout",
      () => processOrgPayout(s.payoutId),
      () => memberRetries(s.overage, s.buyer.userId),
    );

    expect(createPayout).toHaveBeenCalledTimes(1);
    expect(
      await prisma.organizationPayout.findUniqueOrThrow({
        where: { id: s.payoutId },
        select: { status: true, gatewayPayoutId: true, retryCount: true },
      }),
    ).toEqual({ status: "PROCESSING", gatewayPayoutId: null, retryCount: 0 });
    await linked(s.earningId, s.payoutId);

    await memberPays(s.overage);
    await prisma.$executeRaw`UPDATE "OrganizationPayout" SET "updatedAt" = ${new Date(Date.now() - 2 * DAY_MS)} WHERE id = ${s.payoutId}`;
    await handleStuckPayouts({ limit: 500 });

    expect(createPayout).toHaveBeenCalledTimes(2);
    expect(sentBody(1)).toEqual(sentBody(0));
  });

  it("a send whose transaction loses a conflict is read again from the start and goes out once", async () => {
    const s = await seedBatched();
    // A write on the overage the send reads, committed while the send's transaction is open.
    mockAfterGate = {
      left: 2,
      run: async () => {
        await prisma.overageEvent.update({
          where: { id: s.overage.overageId },
          data: { basePaise: { increment: 0 } },
          select: { id: true },
        });
      },
    };

    const out = await processOrgPayout(s.payoutId);

    expect(out).toMatchObject({ submittedToGateway: true, claimed: true });
    expect(gateReads).toBe(3);
    expect(createPayout).toHaveBeenCalledTimes(1);
    expect(
      (
        await prisma.organizationPayout.findUniqueOrThrow({
          where: { id: s.payoutId },
          select: { tdsDeductedAt: true },
        })
      ).tdsDeductedAt,
    ).not.toBeNull();
  });

  it("the send writes only the member overages a retry could make owed, never an organisation accrual behind the same earning", async () => {
    const s = await seedBatched();
    const member = await prisma.overageEvent.findUniqueOrThrow({
      where: { id: s.overage.overageId },
      select: { programAssignmentId: true, bookingUtilizationId: true },
    });
    const accrualPayment = await prisma.payment.create({
      data: {
        amountPaise: BigInt(50_000),
        originalAmountPaise: BigInt(50_000),
        paymentMethod: "NONE",
        paymentIntent: `overage_accrual_${randomUUID()}`,
        paymentGateway: "RAZORPAY",
        paymentStatus: "SUCCEEDED",
        userId: s.buyer.userId,
        parentPaymentId: s.overage.parentId,
        legs: {
          create: {
            source: "OVERAGE_INVOICE_ACCRUAL",
            amountPaise: BigInt(50_000),
          },
        },
      },
      select: { id: true },
    });
    const accrual = await prisma.overageEvent.create({
      data: {
        ...member,
        batchKey: `accrual-${randomUUID()}`,
        overageBehavior: "CHARGE_ORG",
        marginalPaise: BigInt(50_000),
        chargeStatus: "ACCRUED",
        settledAt: new Date(),
        paymentId: accrualPayment.id,
      },
      select: { id: true },
    });
    const version = async (id: string) =>
      (
        await prisma.$queryRaw<{ v: string }[]>`
          SELECT xmin::text AS v FROM "OverageEvent" WHERE id = ${id}`
      )[0].v;
    const memberBefore = await version(s.overage.overageId);
    const accrualBefore = await version(accrual.id);

    await processOrgPayout(s.payoutId);

    expect(createPayout).toHaveBeenCalledTimes(1);
    expect(await version(s.overage.overageId)).not.toBe(memberBefore);
    expect(await version(accrual.id)).toBe(accrualBefore);
  });
});
