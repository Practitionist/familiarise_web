/**
 * A member overage still unpaid stops an already-batched payout on real
 * Postgres. A wallet-funded parent's ₹2,000 overage had FAILED, so ₹9,000 of
 * its earnings were batched; the member's retry (the real order route, FAILED
 * to PENDING with the base carved back out of the wallet leg) then keeps the
 * payout from being sent, at the claim and when it commits between the claim
 * and the send, on both rails. Collecting the overage lets the same payout go.
 */
import { randomUUID } from "node:crypto";
import { NextRequest } from "next/server";
import prisma from "../../../lib/prisma";
import { seedConsultee, seedHost } from "./harness";
import { seedLicensedMember } from "./harness-overage";

let mockUserId = "";
jest.mock("../../../lib/auth-helpers", () => ({
  ...jest.requireActual("../../../lib/auth-helpers"),
  requireApiAuth: async () => ({ session: { user: { id: mockUserId } } }),
}));
jest.mock("../../../lib/payments/core/razorpay", () => ({
  ...jest.requireActual("../../../lib/payments/core/razorpay"),
  getRazorpayClient: () => null,
  createRazorpayOrder: async (o: { amount: number; currency: string }) => ({
    id: `order_dbtier_${jest.requireActual("node:crypto").randomUUID()}`,
    amount: o.amount,
    currency: o.currency,
  }),
}));
/** Runs once, right after the next serializable transaction commits: the claim on either rail. */
let mockAfterClaim: (() => Promise<void>) | null = null;
jest.mock("../../../lib/db/serializable-retry", () => {
  const actual = jest.requireActual("../../../lib/db/serializable-retry");
  return {
    ...actual,
    withSerializableRetry: async (...a: unknown[]) => {
      const out = await actual.withSerializableRetry(...a);
      const hook = mockAfterClaim;
      mockAfterClaim = null;
      if (hook) await hook();
      return out;
    },
  };
});
jest.mock("../../../lib/redis", () => ({
  ...jest.requireActual("../../../lib/redis"),
  acquireLock: jest.fn(async () => "tok"),
  releaseLock: jest.fn(async () => undefined),
  isMockRedis: jest.fn(() => false),
  checkRedisHealth: jest.fn(async () => true),
}));
jest.mock("../../../lib/cron/with-cron-lock", () => ({
  ...jest.requireActual("../../../lib/cron/with-cron-lock"),
  withCronLock: (_name: string, _opts: unknown, fn: () => unknown) => fn(),
}));
jest.mock("../../../lib/feature-flags", () => ({
  ...jest.requireActual("../../../lib/feature-flags"),
  ENABLE_LIVE_PAYOUTS: true,
}));
jest.mock("../../../lib/payments/payouts/balance-preflight", () => ({
  __esModule: true,
  assertPayoutBalance: jest.fn(async () => ({ ok: true })),
}));
const listPayouts = jest.fn();
const createPayout = jest.fn();
jest.mock("../../../lib/payments/payouts/razorpay-payouts", () => ({
  ...jest.requireActual("../../../lib/payments/payouts/razorpay-payouts"),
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
  jest.clearAllMocks();
  mockAfterClaim = null;
  mine = new Set();
  listPayouts.mockImplementation(async (q: { referenceId: string }) => {
    if (!mine.has(q.referenceId)) throw new Error("not this suite's payout");
    return { entity: "collection", items: [] };
  });
  createPayout.mockImplementation(async () => ({
    id: `pout_${randomUUID()}`,
    status: "queued",
  }));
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
      amount: BigInt(PRICE),
      originalAmount: BigInt(PRICE),
      paymentMethod: "wallet",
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
      amount: BigInt(200_000),
      originalAmount: BigInt(193_898),
      taxAmount: BigInt(6_102),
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

describe("the consultant rail", () => {
  async function seedBatched() {
    const host = await seedHost();
    const buyer = await seedConsultee();
    await prisma.payoutAccount.create({
      data: {
        consultantProfileId: host.consultantProfileId,
        provider: "RAZORPAY",
        accountType: "BANK_ACCOUNT",
        razorpayFundAccId: `fa_dbtier_${randomUUID()}`,
        isVerified: true,
        isDefault: true,
      },
      select: { id: true },
    });
    const overage = await seedParentWithFailedOverage(buyer.userId);
    const earning = await prisma.consultantEarnings.create({
      data: {
        consultantProfileId: host.consultantProfileId,
        paymentId: overage.parentId,
        grossAmount: BigInt(PRICE),
        platformFeePaise: BigInt(PRICE - SHARE),
        consultantSharePaise: BigInt(SHARE),
        status: "READY",
        holdUntil: new Date(Date.now() - 60_000),
      },
      select: { id: true },
    });
    const run = await createPayoutBatch([host.consultantProfileId]);
    expect(run).toMatchObject({ minted: 1, failed: 0 });
    const payout = await prisma.consultantPayout.findFirstOrThrow({
      where: { consultantProfileId: host.consultantProfileId },
      select: { id: true, amount: true },
    });
    expect(payout.amount).toBe(SHARE);
    await prisma.consultantPayout.update({
      where: { id: payout.id },
      data: { status: "APPROVED", approvedBy: "admin_dbtier" },
      select: { id: true },
    });
    mine.add(payout.id);
    return { buyer, overage, payoutId: payout.id, earningId: earning.id };
  }
  const payoutOf = (id: string) =>
    prisma.consultantPayout.findUniqueOrThrow({
      where: { id },
      select: { status: true, netAmount: true, providerPayoutId: true },
    });
  const linked = async (earningId: string, payoutId: string) =>
    expect(
      await prisma.consultantEarnings.findUniqueOrThrow({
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
    expect(await payoutOf(s.payoutId)).toMatchObject({
      status: "PROCESSING",
      netAmount: null,
      providerPayoutId: null,
    });
    await linked(s.earningId, s.payoutId);

    // A day on, the gateway holds nothing for it: never staged, it returns to APPROVED with its earnings.
    await memberPays(s.overage);
    await prisma.$executeRaw`UPDATE "ConsultantPayout" SET "updatedAt" = ${new Date(Date.now() - 2 * DAY_MS)} WHERE id = ${s.payoutId}`;
    await handleStuckPayouts({ limit: 500 });
    expect((await payoutOf(s.payoutId)).status).toBe("APPROVED");
    await linked(s.earningId, s.payoutId);

    await processPayoutById(s.payoutId);

    expect(createPayout).toHaveBeenCalledTimes(1);
    expect(createPayout.mock.calls[0][0]).toMatchObject({
      referenceId: s.payoutId,
    });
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
        accountNumberEncrypted: "",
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
        consultantSharePaise: BigInt(0),
        status: "READY",
        holdUntil: null,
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
});
