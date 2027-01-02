/**
 * Risk-gated automatic approval and the payout controls on real Postgres,
 * through the doors that move the money: the batch, "Get paid now", a person's
 * approval and the send. A minted payout is approved without a person only
 * when no gate holds it; the cap per payout splits by whole earnings; the two
 * daily caps hold an approved payout until the next IST day unless an
 * administrator bypasses them for that payout; the stop switch holds minting
 * and sending on both rails and rejects nothing; a paused expert is neither
 * minted, approved nor sent; a missing settings row holds everything.
 */
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { randomUUID } from "node:crypto";
import { Client } from "pg";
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
vi.mock("../../../lib/payments/payouts/balance-preflight", async () => ({
  ...(await vi.importActual<
    typeof import("../../../lib/payments/payouts/balance-preflight")
  >("../../../lib/payments/payouts/balance-preflight")),
  assertPayoutBalance: vi.fn(async function () {
    return { ok: true };
  }),
}));
const createPayout = vi.hoisted(() => vi.fn());
/** Runs once, after a send's start mark committed and before its last check and request. */
let mockBeforeRequest: (() => Promise<void>) | null = vi.hoisted(() => null);
/** Only these references get the gateway's "no payout"; any other row in the shared database reads as a lookup error. */
const mockListable = vi.hoisted(() => new Set<string>());
vi.mock("../../../lib/payments/payouts/razorpay-payouts", async () => ({
  ...(await vi.importActual<
    typeof import("../../../lib/payments/payouts/razorpay-payouts")
  >("../../../lib/payments/payouts/razorpay-payouts")),
  isRazorpayPayoutsConfigured: () => true,
  resolveRazorpayXCredentials: () => ({ keyId: "k", keySecret: "s" }),
  getRazorpayPayoutsService: () => ({
    listPayouts: async (q: { referenceId: string }) => {
      if (!mockListable.has(q.referenceId)) {
        throw new Error("not this suite's payout");
      }
      return { entity: "collection", items: [] };
    },
    // As the real client does: the caller's last check runs just before the request, and a throw sends nothing.
    createPayout: async (body: { beforeSend?: () => Promise<void> }) => {
      const hook = mockBeforeRequest;
      mockBeforeRequest = null;
      await hook?.();
      await body.beforeSend?.();
      return createPayout(body);
    },
    fetchPayout: async () => {
      throw new Error("not called in this suite");
    },
    determinePayoutMode: () => "IMPS",
    generateIdempotencyKey: (id: string) => `idem_${id}`,
  }),
}));
const reportSentryError = vi.hoisted(() => vi.fn());
const reportSentryMessage = vi.hoisted(() => vi.fn());
vi.mock("../../../lib/observability/report", async () => ({
  ...(await vi.importActual<typeof import("../../../lib/observability/report")>(
    "../../../lib/observability/report",
  )),
  reportSentryError: (...a: unknown[]) => reportSentryError(...a),
  reportSentryMessage: (...a: unknown[]) => reportSentryMessage(...a),
}));

/** Runs once, inside a mint after its snapshot and its controls read, before it reads the expert. */
let mockAfterMintControls: (() => Promise<void>) | null = vi.hoisted(
  () => null,
);
/** When set, the next expert send-start mark aborts as a deadlock that outlasted its retries. */
let mockMarkAborts = vi.hoisted(() => false);
/** When set, the next expert send-start mark commits and its reply is then lost. */
let mockMarkReplyLost = vi.hoisted(() => false);
/** Runs once, after a send's staging committed and before its send-start mark. */
let mockBeforeMark: (() => Promise<void>) | null = vi.hoisted(() => null);

/** Runs once, just before a chosen read of the controls: the hook for a write landing at that moment. */
let mockBeforeControlsRead: { skip: number; run: () => Promise<void> } | null =
  vi.hoisted(() => null);
vi.mock("../../../lib/payments/payouts/payout-controls", async () => {
  const actual = await vi.importActual<
    typeof import("../../../lib/payments/payouts/payout-controls")
  >("../../../lib/payments/payouts/payout-controls");
  const beforeRead = async () => {
    const hook = mockBeforeControlsRead;
    if (hook && hook.skip > 0) hook.skip -= 1;
    else if (hook) {
      mockBeforeControlsRead = null;
      await hook.run();
    }
  };
  return {
    ...actual,
    readPayoutControls: async (
      ...args: Parameters<typeof actual.readPayoutControls>
    ) => {
      await beforeRead();
      return actual.readPayoutControls(...args);
    },
    // The suite moves the IST day with a faked process clock, so the claim's database clock follows it here.
    databaseNow: async () => new Date(),
    readPayoutControlsForMint: async (
      ...args: Parameters<typeof actual.readPayoutControlsForMint>
    ) => {
      await beforeRead();
      const controls = await actual.readPayoutControlsForMint(...args);
      const after = mockAfterMintControls;
      mockAfterMintControls = null;
      await after?.();
      return controls;
    },
    markExpertSendStarting: async (
      ...a: Parameters<typeof actual.markExpertSendStarting>
    ) => {
      const before = mockBeforeMark;
      mockBeforeMark = null;
      await before?.();
      if (mockMarkAborts) {
        mockMarkAborts = false;
        throw new Error("deadlock detected (SQLSTATE 40P01)");
      }
      const start = await actual.markExpertSendStarting(...a);
      if (mockMarkReplyLost) {
        mockMarkReplyLost = false;
        throw new Error("Connection terminated unexpectedly");
      }
      return start;
    },
  };
});

/** Runs once, inside a send's last gate transaction after its gate read: a brake committing before the send starts. */
let mockAtSendBoundary: (() => Promise<void>) | null = vi.hoisted(() => null);
vi.mock("../../../lib/payments/payouts/shared-lifecycle", async () => {
  const actual = await vi.importActual<
    typeof import("../../../lib/payments/payouts/shared-lifecycle")
  >("../../../lib/payments/payouts/shared-lifecycle");
  return {
    ...actual,
    lockMemberOveragesForSend: async (
      ...a: Parameters<typeof actual.lockMemberOveragesForSend>
    ) => {
      const hook = mockAtSendBoundary;
      mockAtSendBoundary = null;
      await hook?.();
      return actual.lockMemberOveragesForSend(...a);
    },
  };
});

import { createRunFailureReporter } from "../../../lib/observability/run-failures";
import { debitAccountFingerprint } from "../../../lib/payments/payouts/razorpay-payouts";
import {
  approvePayout,
  createInstantPayout,
  createPayoutBatch,
  createPayoutBatchSlice,
  InstantPayoutError,
  previewInstantPayout,
  processApprovedPayouts,
  processPayoutById,
  retryStagedExpertPayout,
} from "../../../lib/payments/payouts/payout-service";
import {
  bypassDailyPayoutCaps,
  PayoutCreationStoppedError,
  PayoutExpertPausedError,
  pauseExpertPayouts,
  payoutsOnTheirWay,
  resumeExpertPayouts,
  sentTodayPaise,
  setPayoutsStopped,
} from "../../../lib/payments/payouts/payout-controls";
import { runProcessPayouts } from "../../../lib/payments/payouts/scheduled-runs";
import { handleStuckPayouts } from "../../../scripts/payouts/handle-stuck-payouts";
import { formatNotificationMoney } from "../../../lib/novu/humanize";
import {
  createOrgPayoutBatch,
  processOrgPayout,
  processPendingOrgPayouts,
  retryStagedOrgPayout,
} from "../../../lib/payments/payouts/org-payout-service";
import { releaseEarningsFromHold } from "../../../scripts/earnings/release-earnings";
import { lockExpertPayoutDefault } from "../../../lib/payments/payouts/payout-account-change";
import { assertPayoutBalance } from "../../../lib/payments/payouts/balance-preflight";

const DAY_MS = 24 * 60 * 60 * 1000;
const COOLING_OFF_MS = 48 * 60 * 60 * 1000;
const rupees = (r: number) => r * 100;

/** The suite's settings unless a test states others; no daily cap, so nothing here waits on another suite's sends. */
const SETTINGS = {
  payoutsStopped: false,
  autoApproveLimitPaise: rupees(2_500),
  perPayoutCapPaise: rupees(5_000) as number | null,
  platformDailyCapPaise: null as number | null,
  expertDailyCapPaise: null as number | null,
};

async function setControls(over: Partial<typeof SETTINGS> = {}) {
  await prisma.platformPayoutConfig.deleteMany();
  await prisma.platformPayoutConfig.create({
    data: { id: "singleton", ...SETTINGS, ...over },
  });
}

let buyerId: string;
let adminId: string;
let savedDebitAccount: string | undefined;
beforeAll(async () => {
  process.env.ENABLE_LIVE_PAYOUTS = "true";
  // Before every payment seeded here, so none of them is practice money.
  process.env.PAYMENTS_LIVE_FROM = "2026-12-31T00:00:00+05:30";
  savedDebitAccount = process.env.RAZORPAYX_ACCOUNT_NUMBER;
  process.env.RAZORPAYX_ACCOUNT_NUMBER = "2323230011112222";
  buyerId = (await seedLearner()).userId;
  adminId = (await seedLearner()).userId;
});
afterAll(async () => {
  await prisma.platformPayoutConfig.deleteMany();
  delete process.env.PAYMENTS_LIVE_FROM;
  if (savedDebitAccount === undefined) {
    delete process.env.RAZORPAYX_ACCOUNT_NUMBER;
  } else {
    process.env.RAZORPAYX_ACCOUNT_NUMBER = savedDebitAccount;
  }
});
beforeEach(async () => {
  vi.clearAllMocks();
  mockBeforeControlsRead = null;
  mockAtSendBoundary = null;
  mockMarkAborts = false;
  mockMarkReplyLost = false;
  mockBeforeMark = null;
  mockAfterMintControls = null;
  mockBeforeRequest = null;
  createPayout.mockImplementation(async function () {
    return { id: `pout_${randomUUID()}` };
  });
  await setControls();
});

/** An expert with a verified default account; `changedDaysAgo` dates its last details submission. */
async function seedExpert(opts: { changedDaysAgo?: number } = {}) {
  const host = await seedHost();
  await prisma.payoutAccount.create({
    data: {
      expertProfileId: host.expertProfileId,
      provider: "RAZORPAY",
      accountType: "BANK_ACCOUNT",
      razorpayFundAccId: `fa_dbtier_${randomUUID()}`,
      isVerified: true,
      nameCheck: "MATCHED",
      isDefault: true,
      payoutsAllowedFromAt:
        opts.changedDaysAgo === undefined
          ? null
          : new Date(
              Date.now() - opts.changedDaysAgo * DAY_MS + COOLING_OFF_MS,
            ),
    },
  });
  return host.expertProfileId;
}

/** One earning of the expert on a fresh card payment, READY unless stated; `ageMinutes` orders the earnings. */
async function earning(
  expertProfileId: string,
  shareRupees: number,
  opts: { ageMinutes?: number; status?: "READY" | "PENDING" } = {},
) {
  const gross = BigInt(rupees(shareRupees) * 2);
  const payment = await prisma.payment.create({
    data: {
      amountPaise: gross,
      originalAmountPaise: gross,
      paymentMethod: "CARD",
      paymentIntent: `order_dbtier_${randomUUID()}`,
      paymentGateway: "RAZORPAY",
      paymentStatus: "SUCCEEDED",
      userId: buyerId,
      isMockPayment: true,
      legs: { create: [{ source: "CARD", amountPaise: gross }] },
      expiresAt: null,
    },
  });
  return prisma.expertEarnings.create({
    data: {
      expertProfileId,
      paymentId: payment.id,
      grossAmountPaise: gross,
      platformFeePaise: gross - BigInt(rupees(shareRupees)),
      expertSharePaise: BigInt(rupees(shareRupees)),
      status: opts.status ?? "READY",
      holdUntilAt: new Date(Date.now() - 60_000),
      createdAt: new Date(Date.now() - (opts.ageMinutes ?? 0) * 60_000),
    },
  });
}

/** An earlier payout of the expert, as an earlier send left it. */
async function earlierPayout(
  expertProfileId: string,
  amountRupees: number,
  status: "COMPLETED" | "FAILED" | "REVERSED" | "CANCELLED",
) {
  await prisma.expertPayout.create({
    data: {
      expertProfileId,
      provider: "RAZORPAY",
      amountPaise: BigInt(rupees(amountRupees)),
      status,
      method: "BANK_TRANSFER",
      idempotencyKey: `dbtier_earlier_${randomUUID()}`,
      createdAt: new Date(Date.now() - 30 * DAY_MS),
    },
  });
}

/** The administrator's batch for one expert, and the payout it minted. */
async function mint(expertProfileId: string) {
  const run = await createPayoutBatch([expertProfileId]);
  expect(run).toMatchObject({ minted: 1, failed: 0 });
  return prisma.expertPayout.findFirstOrThrow({
    where: { expertProfileId, batchId: run.batchId },
  });
}

const payoutOf = (id: string) =>
  prisma.expertPayout.findUniqueOrThrow({ where: { id } });

/** A first send whose request never started, as it is left for the next run: approved, nothing staged, no admission. */
const RELEASED = {
  status: "APPROVED",
  tdsDeductedAt: null,
  netAmountPaise: null,
  dailyCapAdmittedAt: null,
  sendStartedAt: null,
  sentFundAccountId: null,
  debitAccountHash: null,
};

describe("the risk gates at mint", () => {
  it("a first payout of ₹1,800 is held with FIRST_PAYOUT", async () => {
    const cp = await seedExpert();
    await earning(cp, 1_800);
    const payout = await mint(cp);
    expect(payout).toMatchObject({
      amountPaise: rupees(1_800),
      status: "PENDING",
      holdGates: ["FIRST_PAYOUT"],
      approvedBy: null,
    });
  });

  it("a second payout of ₹1,900 after a completed ₹1,800 goes automatically", async () => {
    const cp = await seedExpert();
    await earlierPayout(cp, 1_800, "COMPLETED");
    await earning(cp, 1_900);
    expect(await mint(cp)).toMatchObject({
      status: "APPROVED",
      approvedBy: "SYSTEM_AUTO_APPROVE",
      holdGates: [],
    });
  });

  it("a failed ₹1,800 does not count: the next ₹1,800 is still FIRST_PAYOUT", async () => {
    const cp = await seedExpert();
    await earlierPayout(cp, 1_800, "FAILED");
    await earlierPayout(cp, 1_800, "CANCELLED");
    await earning(cp, 1_800);
    expect(await mint(cp)).toMatchObject({
      status: "PENDING",
      holdGates: ["FIRST_PAYOUT"],
    });
  });

  it("₹6,500 after a largest earlier of ₹2,000 is held with THREE_TIMES_LARGEST only", async () => {
    await setControls({
      autoApproveLimitPaise: rupees(10_000),
      perPayoutCapPaise: rupees(10_000),
    });
    const cp = await seedExpert();
    await earlierPayout(cp, 2_000, "COMPLETED");
    await earlierPayout(cp, 1_000, "COMPLETED");
    await earning(cp, 6_500);
    expect(await mint(cp)).toMatchObject({
      status: "PENDING",
      holdGates: ["THREE_TIMES_LARGEST"],
    });
  });

  it("₹2,000 after a largest earlier of ₹500 is held with THREE_TIMES_LARGEST under a ₹2,500 limit", async () => {
    const cp = await seedExpert();
    await earlierPayout(cp, 500, "COMPLETED");
    await earning(cp, 2_000);
    expect(await mint(cp)).toMatchObject({
      status: "PENDING",
      holdGates: ["THREE_TIMES_LARGEST"],
    });
  });

  it("a REVERSED ₹3,000 is not the largest earlier: ₹3,500 after a completed ₹1,000 is held", async () => {
    await setControls({
      autoApproveLimitPaise: rupees(10_000),
      perPayoutCapPaise: rupees(10_000),
    });
    const cp = await seedExpert();
    await earlierPayout(cp, 3_000, "REVERSED");
    await earlierPayout(cp, 1_000, "COMPLETED");
    await earning(cp, 3_500);
    expect(await mint(cp)).toMatchObject({
      status: "PENDING",
      holdGates: ["THREE_TIMES_LARGEST"],
    });
  });

  it("₹2,600 is held with ABOVE_AUTO_LIMIT and ₹2,500 goes, in the batch and in Get paid now", async () => {
    const expert = async (amount: number) => {
      const cp = await seedExpert();
      await earlierPayout(cp, 2_000, "COMPLETED");
      await earning(cp, amount);
      return cp;
    };
    expect(await mint(await expert(2_600))).toMatchObject({
      status: "PENDING",
      holdGates: ["ABOVE_AUTO_LIMIT"],
    });
    expect(await mint(await expert(2_500))).toMatchObject({
      status: "APPROVED",
      holdGates: [],
    });

    const held = await createInstantPayout(await expert(2_600));
    expect(held).toMatchObject({
      awaitingApproval: true,
      status: "AWAITING_APPROVAL",
    });
    expect(await payoutOf(held.payoutId)).toMatchObject({
      status: "PENDING",
      isInstant: true,
      holdGates: ["ABOVE_AUTO_LIMIT"],
    });
    const sent = await createInstantPayout(await expert(2_500));
    expect(sent).toMatchObject({ awaitingApproval: false });
    expect(await payoutOf(sent.payoutId)).toMatchObject({
      status: "PROCESSING",
      approvedBy: "SYSTEM_AUTO_APPROVE",
      holdGates: [],
    });
  });

  it("details changed 3 days ago hold a ₹1,200 payout with ACCOUNT_CHANGED; 8 days ago it goes", async () => {
    const recent = await seedExpert({ changedDaysAgo: 3 });
    await earlierPayout(recent, 1_000, "COMPLETED");
    await earning(recent, 1_200);
    expect(await mint(recent)).toMatchObject({
      status: "PENDING",
      holdGates: ["ACCOUNT_CHANGED"],
    });

    const settled = await seedExpert({ changedDaysAgo: 8 });
    await earlierPayout(settled, 1_000, "COMPLETED");
    await earning(settled, 1_200);
    expect(await mint(settled)).toMatchObject({
      status: "APPROVED",
      holdGates: [],
    });
  });

  it("a bank change committing just before the mint's transaction holds a ₹2,000 payout with ACCOUNT_CHANGED", async () => {
    const cp = await seedExpert();
    await earlierPayout(cp, 1_000, "COMPLETED");
    await earning(cp, 2_000);
    // The batch reads the controls once before it mints; the change commits at the mint's own read, three days back.
    mockBeforeControlsRead = {
      skip: 1,
      run: async () => {
        await prisma.payoutAccount.updateMany({
          where: { expertProfileId: cp },
          data: {
            payoutsAllowedFromAt: new Date(
              Date.now() - 3 * DAY_MS + COOLING_OFF_MS,
            ),
          },
        });
      },
    };

    const payout = await mint(cp);

    expect(payout).toMatchObject({
      status: "PENDING",
      approvedBy: null,
      holdGates: ["ACCOUNT_CHANGED"],
    });
  });

  it("a first payout of ₹6,000 records FIRST_PAYOUT and ABOVE_AUTO_LIMIT", async () => {
    await setControls({ perPayoutCapPaise: rupees(10_000) });
    const cp = await seedExpert();
    await earning(cp, 6_000);
    expect(await mint(cp)).toMatchObject({
      status: "PENDING",
      holdGates: ["FIRST_PAYOUT", "ABOVE_AUTO_LIMIT"],
    });
  });

  it("the database refuses SYSTEM_AUTO_APPROVE on a held payout", async () => {
    const cp = await seedExpert();
    await earning(cp, 1_800);
    const held = await mint(cp);
    await expect(
      prisma.expertPayout.updateMany({
        where: { id: held.id, status: "PENDING" },
        data: { status: "APPROVED", approvedBy: "SYSTEM_AUTO_APPROVE" },
      }),
    ).rejects.toThrow(/expert_payout_held_never_auto_approved/);
    // A person may approve it.
    await approvePayout(held.id, adminId);
    expect(await payoutOf(held.id)).toMatchObject({
      status: "APPROVED",
      approvedBy: adminId,
      holdGates: ["FIRST_PAYOUT"],
    });
  });

  it("with no settings row every payout waits for a person: ₹300 records ABOVE_AUTO_LIMIT", async () => {
    await prisma.platformPayoutConfig.deleteMany();
    const cp = await seedExpert();
    await earlierPayout(cp, 1_000, "COMPLETED");
    await earning(cp, 300);
    expect(await mint(cp)).toMatchObject({
      status: "PENDING",
      holdGates: ["ABOVE_AUTO_LIMIT"],
      approvedBy: null,
    });
  });
});

describe("the database's own rules, NULL included", () => {
  it("automatic approval needs a recorded, empty gate list: a NULL list is refused, an empty one is not", async () => {
    const cp = await seedExpert();
    await earning(cp, 1_800);
    const held = await mint(cp);
    await expect(
      prisma.$executeRaw`UPDATE "ExpertPayout" SET "holdGates" = NULL, status = 'APPROVED', "approvedBy" = 'SYSTEM_AUTO_APPROVE' WHERE id = ${held.id}`,
    ).rejects.toThrow(/expert_payout_held_never_auto_approved/);
    await expect(
      prisma.$executeRaw`UPDATE "ExpertPayout" SET "holdGates" = '{}', status = 'APPROVED', "approvedBy" = 'SYSTEM_AUTO_APPROVE' WHERE id = ${held.id}`,
    ).resolves.toBe(1);
  });

  it("a daily-cap bypass without who made it is refused", async () => {
    const cp = await seedExpert();
    await earning(cp, 1_800);
    const payout = await mint(cp);
    await expect(
      prisma.$executeRaw`UPDATE "ExpertPayout" SET "dailyCapBypassedAt" = now() WHERE id = ${payout.id}`,
    ).rejects.toThrow(/expert_payout_daily_cap_bypass_recorded/);
    await expect(
      prisma.$executeRaw`UPDATE "ExpertPayout" SET "dailyCapBypassedBy" = 'admin_dbtier' WHERE id = ${payout.id}`,
    ).rejects.toThrow(/expert_payout_daily_cap_bypass_recorded/);
  });

  it("the controls' bounds: every cap NULL is allowed, and each bound refuses its breach", async () => {
    const write = (over: Partial<typeof SETTINGS>) => setControls(over);
    await expect(
      write({
        autoApproveLimitPaise: rupees(1_00_000),
        perPayoutCapPaise: null,
        platformDailyCapPaise: null,
        expertDailyCapPaise: null,
      }),
    ).resolves.toBeUndefined();
    for (const breach of [
      { perPayoutCapPaise: 24_999, autoApproveLimitPaise: 0 },
      { platformDailyCapPaise: 24_999 },
      { expertDailyCapPaise: 24_999 },
      { autoApproveLimitPaise: rupees(5_001) },
      { expertDailyCapPaise: rupees(4_999) },
      { platformDailyCapPaise: rupees(4_999) },
      { autoApproveLimitPaise: -1 },
    ]) {
      await expect(write(breach)).rejects.toThrow(
        /platform_payout_config_amounts/,
      );
    }
    await expect(
      prisma.$executeRaw`INSERT INTO "PlatformPayoutConfig" ("id", "payoutsStopped", "autoApproveLimitPaise", "updatedAt") VALUES ('another', false, 0, now())`,
    ).rejects.toThrow(/platform_payout_config_singleton/);
  });
});

describe("the cap per payout", () => {
  it("cap ₹5,000 mints ₹4,500 from earnings of ₹3,000, ₹1,500 and ₹1,000, leaving ₹1,000 READY for the next window, reported once", async () => {
    const cp = await seedExpert();
    await earlierPayout(cp, 3_000, "COMPLETED");
    await setControls({ autoApproveLimitPaise: rupees(5_000) });
    const oldest = await earning(cp, 3_000, { ageMinutes: 30 });
    const middle = await earning(cp, 1_500, { ageMinutes: 20 });
    const newest = await earning(cp, 1_000, { ageMinutes: 10 });
    const windowStart = new Date(Date.now() - 60_000);

    const slice = await createPayoutBatchSlice({ limit: 500, windowStart });
    expect(slice.stopped).toBe(false);
    const payout = await prisma.expertPayout.findFirstOrThrow({
      where: { expertProfileId: cp, batchId: slice.batchId },
    });
    expect(payout).toMatchObject({
      amountPaise: rupees(4_500),
      status: "APPROVED",
    });
    const statusOf = async (id: string) =>
      (await prisma.expertEarnings.findUniqueOrThrow({ where: { id } })).status;
    expect(await statusOf(oldest.id)).toBe("BATCHED");
    expect(await statusOf(middle.id)).toBe("BATCHED");
    expect(await statusOf(newest.id)).toBe("READY");
    expect(
      reportSentryMessage.mock.calls.filter(
        ([op]) => op === "payout-batch-cap-split",
      ),
    ).toHaveLength(1);

    // One batch payout per window: a later slice of the same window leaves the ₹1,000 for the next one.
    const again = await createPayoutBatchSlice({ limit: 500, windowStart });
    expect(
      await prisma.expertPayout.count({
        where: { expertProfileId: cp, batchId: again.batchId },
      }),
    ).toBe(0);
    expect(await statusOf(newest.id)).toBe("READY");
  });

  it("a single ₹8,000 earning over a ₹5,000 cap is minted alone and held with ABOVE_PAYOUT_CAP", async () => {
    const cp = await seedExpert();
    await earlierPayout(cp, 3_000, "COMPLETED");
    await setControls({ autoApproveLimitPaise: rupees(5_000) });
    await earning(cp, 8_000, { ageMinutes: 20 });
    const later = await earning(cp, 1_000, { ageMinutes: 10 });
    expect(await mint(cp)).toMatchObject({
      amountPaise: rupees(8_000),
      status: "PENDING",
      holdGates: ["ABOVE_AUTO_LIMIT", "ABOVE_PAYOUT_CAP"],
    });
    expect(
      (
        await prisma.expertEarnings.findUniqueOrThrow({
          where: { id: later.id },
        })
      ).status,
    ).toBe("READY");
  });
});

describe("the daily caps", () => {
  const TEN_AM_IST = new Date("2031-01-15T04:30:00.000Z");
  const FIVE_PAST_MIDNIGHT_IST = new Date("2031-01-15T18:35:00.000Z");
  const BEFORE_IST_MIDNIGHT = new Date("2031-01-16T18:29:59.000Z");
  const AFTER_IST_MIDNIGHT = new Date("2031-01-16T18:30:01.000Z");
  // Only the clock is faked, so Prisma's and pg's timers keep running.
  const atTime = (now: Date) =>
    vi.useFakeTimers({
      now,
      toFake: ["Date"],
    });
  afterEach(() => {
    vi.useRealTimers();
  });

  /** An approved payout of the expert, past every gate; daily caps act only at the send. */
  async function approved(cp: string, amountRupees: number) {
    await earning(cp, amountRupees);
    const payout = await mint(cp);
    expect(payout.status).toBe("APPROVED");
    return payout.id;
  }
  async function trustedExpert() {
    const cp = await seedExpert();
    await earlierPayout(cp, 10_000, "COMPLETED");
    return cp;
  }
  const status = async (id: string) => (await payoutOf(id)).status;
  /** Every other APPROVED payout in the shared database leaves the run's cohort, so the run sees only these. */
  async function onlyInTheRun(ids: string[]) {
    await prisma.expertPayout.updateMany({
      where: { status: "APPROVED", id: { notIn: ids } },
      data: { retryCount: 3 },
    });
  }
  /** Approval times one minute apart, in this order, since the faked clock stands still. */
  async function approvedInOrder(ids: string[]) {
    for (const [i, id] of ids.entries()) {
      await prisma.expertPayout.update({
        where: { id },
        data: { approvedAt: new Date(Date.now() - (ids.length - i) * 60_000) },
      });
    }
  }

  it("platform ₹25,000 and per expert ₹10,000: a payout waits if it would cross either, and goes after IST midnight", async () => {
    atTime(TEN_AM_IST);
    // Another suite's unsent claims count too; the platform cap sits ₹25,000 above them.
    const already = await sentTodayPaise(prisma, new Date());
    await setControls({
      autoApproveLimitPaise: rupees(1_00_000),
      perPayoutCapPaise: null,
      platformDailyCapPaise: already + rupees(25_000),
      expertDailyCapPaise: rupees(10_000),
    });
    const a = await trustedExpert();
    const a1 = await approved(a, 6_000);
    expect(await processPayoutById(a1)).toMatchObject({ success: true });
    const a2 = await approved(a, 3_000);
    expect(await processPayoutById(a2)).toMatchObject({ success: true });
    const a3 = await approved(a, 2_000);
    expect(await processPayoutById(a3)).toMatchObject({
      skipped: true,
      capWait: { caps: ["EXPERT_DAILY_CAP"], amountPaise: rupees(2_000) },
    });

    const b1 = await approved(await trustedExpert(), 9_000);
    expect(await processPayoutById(b1)).toMatchObject({ success: true });
    // ₹25,000 exactly: a cap may be reached, not crossed.
    const c1 = await approved(await trustedExpert(), 7_000);
    expect(await processPayoutById(c1)).toMatchObject({ success: true });
    const d1 = await approved(await trustedExpert(), 500);
    expect(await processPayoutById(d1)).toMatchObject({
      skipped: true,
      capWait: { caps: ["PLATFORM_DAILY_CAP"] },
    });
    expect(await status(a3)).toBe("APPROVED");
    expect(await status(d1)).toBe("APPROVED");
    expect(createPayout).toHaveBeenCalledTimes(4);

    atTime(FIVE_PAST_MIDNIGHT_IST);
    // A payout first sent yesterday is not counted today, though it is still in flight.
    expect(await status(a1)).toBe("PROCESSING");
    expect(await sentTodayPaise(prisma, new Date(), a)).toBe(0);
    expect(await processPayoutById(a3)).toMatchObject({ success: true });
    expect(await processPayoutById(d1)).toMatchObject({ success: true });
    expect(await status(a3)).toBe("PROCESSING");
    expect(await status(d1)).toBe("PROCESSING");
  });

  it("a cap set to NULL never holds", async () => {
    atTime(TEN_AM_IST);
    await setControls({
      autoApproveLimitPaise: rupees(1_00_000),
      perPayoutCapPaise: null,
      platformDailyCapPaise: null,
      expertDailyCapPaise: null,
    });
    const cp = await trustedExpert();
    const big = await approved(cp, 26_000);
    expect(await processPayoutById(big)).toMatchObject({ success: true });
    const more = await approved(cp, 26_000);
    expect(await processPayoutById(more)).toMatchObject({ success: true });
  });

  it("the bypass sends one payout over a daily cap and nothing else, and its amount counts for later ones", async () => {
    atTime(TEN_AM_IST);
    await setControls({
      autoApproveLimitPaise: rupees(1_00_000),
      perPayoutCapPaise: null,
      expertDailyCapPaise: rupees(10_000),
    });
    const cp = await trustedExpert();
    const big = await approved(cp, 12_000);
    expect(await processPayoutById(big)).toMatchObject({ skipped: true });
    const small = await approved(cp, 500);

    await prisma.$transaction((tx) =>
      bypassDailyPayoutCaps(tx, big, adminId, new Date()),
    );
    expect(await payoutOf(big)).toMatchObject({
      dailyCapBypassedBy: adminId,
      dailyCapBypassedAt: expect.any(Date),
    });
    expect(await processPayoutById(big)).toMatchObject({ success: true });
    // The ₹12,000 counts toward the expert's day, so the ₹500 waits.
    expect(await processPayoutById(small)).toMatchObject({
      skipped: true,
      capWait: { caps: ["EXPERT_DAILY_CAP"] },
    });
    // A payout already sent cannot be bypassed.
    await expect(
      prisma.$transaction((tx) =>
        bypassDailyPayoutCaps(tx, big, adminId, new Date()),
      ),
    ).rejects.toMatchObject({ code: "PAYOUT_NOT_APPROVED" });
  });

  it("the bypass does not beat the stop switch or a pause", async () => {
    atTime(TEN_AM_IST);
    await setControls({
      autoApproveLimitPaise: rupees(1_00_000),
      perPayoutCapPaise: null,
      expertDailyCapPaise: rupees(10_000),
    });
    const cp = await trustedExpert();
    const big = await approved(cp, 11_000);
    await prisma.$transaction((tx) =>
      bypassDailyPayoutCaps(tx, big, adminId, new Date()),
    );

    await prisma.$transaction((tx) => setPayoutsStopped(tx, true));
    expect(await processPayoutById(big)).toMatchObject({ skipped: true });
    expect(await status(big)).toBe("APPROVED");
    await prisma.$transaction((tx) => setPayoutsStopped(tx, false));

    await prisma.$transaction((tx) => pauseExpertPayouts(tx, cp, new Date()));
    expect(await processPayoutById(big)).toMatchObject({ skipped: true });
    expect(await status(big)).toBe("APPROVED");
    expect(createPayout).not.toHaveBeenCalled();

    await prisma.$transaction((tx) => resumeExpertPayouts(tx, cp));
    expect(await processPayoutById(big)).toMatchObject({ success: true });
  });

  it("the run reports once when payouts wait on a cap, with how many, their total and which cap", async () => {
    atTime(TEN_AM_IST);
    await setControls({
      autoApproveLimitPaise: rupees(1_00_000),
      perPayoutCapPaise: null,
      expertDailyCapPaise: rupees(10_000),
    });
    const cp = await trustedExpert();
    const first = await approved(cp, 6_000);
    expect(await processPayoutById(first)).toMatchObject({ success: true });
    const second = await approved(cp, 5_000);
    const third = await approved(cp, 6_000);
    await onlyInTheRun([second, third]);

    const run = await runProcessPayouts({ limit: 200 });

    expect(await status(second)).toBe("APPROVED");
    expect(await status(third)).toBe("APPROVED");
    const reports = reportSentryError.mock.calls.filter(
      ([, opts]) => opts?.op === "payout.held-by-daily-cap",
    );
    expect(reports).toHaveLength(1);
    expect(reports[0][1].extra.count).toBe(1);
    const [held] = reports[0][1].extra.sample;
    expect(held).toMatchObject({
      waiting: 2,
      totalPaise: rupees(11_000),
      caps: ["EXPERT_DAILY_CAP"],
    });
    expect([...held.payoutIds].sort()).toEqual([second, third].sort());
    expect(run.notice).toBe(
      `2 approved payout(s) totalling ${rupees(11_000)} paise wait for EXPERT_DAILY_CAP`,
    );
  });

  it("a payout a cap holds takes no start and no share of the balance check: limit 1, an oldest ₹500 held, a later ₹6,000 goes", async () => {
    atTime(TEN_AM_IST);
    await setControls({
      autoApproveLimitPaise: rupees(1_00_000),
      perPayoutCapPaise: null,
      expertDailyCapPaise: rupees(10_000),
    });
    const x = await trustedExpert();
    expect(await processPayoutById(await approved(x, 9_800))).toMatchObject({
      success: true,
    });
    const held = await approved(x, 500);
    const sendable = await approved(await trustedExpert(), 6_000);
    await approvedInOrder([held, sendable]);
    await onlyInTheRun([held, sendable]);
    createPayout.mockClear();

    await processApprovedPayouts({ limit: 1 });

    expect(await status(held)).toBe("APPROVED");
    expect(await status(sendable)).toBe("PROCESSING");
    expect(createPayout.mock.calls.map(([body]) => body.referenceId)).toEqual([
      sendable,
    ]);
  });

  it("five payouts a cap holds ahead of one that can go do not stop it, and the run still starts only one", async () => {
    atTime(TEN_AM_IST);
    await setControls({
      autoApproveLimitPaise: rupees(1_00_000),
      perPayoutCapPaise: null,
      expertDailyCapPaise: rupees(10_000),
    });
    const x = await trustedExpert();
    expect(await processPayoutById(await approved(x, 9_800))).toMatchObject({
      success: true,
    });
    const held: string[] = [];
    for (let i = 0; i < 5; i += 1) held.push(await approved(x, 500));
    const y = await trustedExpert();
    const sendable = await approved(y, 6_000);
    const later = await approved(y, 1_000);
    await approvedInOrder([...held, sendable, later]);
    await onlyInTheRun([...held, sendable, later]);
    createPayout.mockClear();

    const results = await processApprovedPayouts({ limit: 1 });

    for (const id of held) expect(await status(id)).toBe("APPROVED");
    expect(await status(sendable)).toBe("PROCESSING");
    expect(await status(later)).toBe("APPROVED");
    expect(createPayout).toHaveBeenCalledTimes(1);
    expect(results.filter((r) => r.capWait)).toHaveLength(5);
  });

  /** ₹10,000 of platform headroom today, an older ₹9,000 of one expert and a later ₹2,000 of another, alone in the run. */
  async function nineThenTwo() {
    atTime(TEN_AM_IST);
    const already = await sentTodayPaise(prisma, new Date());
    await setControls({
      autoApproveLimitPaise: rupees(1_00_000),
      perPayoutCapPaise: null,
      platformDailyCapPaise: already + rupees(10_000),
    });
    const older = await trustedExpert();
    const nine = await approved(older, 9_000);
    const two = await approved(await trustedExpert(), 2_000);
    await approvedInOrder([nine, two]);
    await onlyInTheRun([nine, two]);
    createPayout.mockClear();
    return { older, nine, two };
  }

  it("a paused expert's ₹9,000 takes none of the platform headroom: another expert's ₹2,000 goes this run", async () => {
    const { older, nine, two } = await nineThenTwo();
    await prisma.$transaction((tx) =>
      pauseExpertPayouts(tx, older, new Date()),
    );

    await processApprovedPayouts({});

    expect(await status(nine)).toBe("APPROVED");
    expect(await status(two)).toBe("PROCESSING");
    expect(createPayout.mock.calls.map(([body]) => body.referenceId)).toEqual([
      two,
    ]);
  });

  it("a ₹9,000 the claim skips gives its headroom back: a pause landing after the plan still lets the ₹2,000 go", async () => {
    const { older, nine, two } = await nineThenTwo();
    // The run's own read of the controls plans the caps; the pause lands before the ₹9,000's claim reads them.
    mockBeforeControlsRead = {
      skip: 1,
      run: async () => {
        await prisma.$transaction((tx) =>
          pauseExpertPayouts(tx, older, new Date()),
        );
      },
    };

    await processApprovedPayouts({});

    expect(await status(nine)).toBe("APPROVED");
    expect(await status(two)).toBe("PROCESSING");
    expect(createPayout.mock.calls.map(([body]) => body.referenceId)).toEqual([
      two,
    ]);
  });

  it("a one-send run whose oldest ₹500 is skipped at its claim starts the ₹6,000 behind it under ₹6,000 of headroom", async () => {
    atTime(TEN_AM_IST);
    const already = await sentTodayPaise(prisma, new Date());
    await setControls({
      autoApproveLimitPaise: rupees(1_00_000),
      perPayoutCapPaise: null,
      platformDailyCapPaise: already + rupees(6_000),
    });
    const first = await trustedExpert();
    const small = await approved(first, 500);
    const large = await approved(await trustedExpert(), 6_000);
    await approvedInOrder([small, large]);
    await onlyInTheRun([small, large]);
    createPayout.mockClear();
    // The plan admits the ₹500 and holds the ₹6,000; the ₹500's expert is paused before its claim.
    mockBeforeControlsRead = {
      skip: 1,
      run: async () => {
        await prisma.$transaction((tx) =>
          pauseExpertPayouts(tx, first, new Date()),
        );
      },
    };

    await processApprovedPayouts({ limit: 1 });

    expect(await status(small)).toBe("APPROVED");
    expect(await status(large)).toBe("PROCESSING");
    expect(createPayout.mock.calls.map(([body]) => body.referenceId)).toEqual([
      large,
    ]);
  });

  it.each([
    // The check summed the oldest ₹500 alone. Skipped at its claim, it gives its share back, and ₹10,000 was read.
    [
      "a ₹10,000 balance read starts the ₹6,000 behind it",
      10_000,
      "PROCESSING",
    ],
    // ₹5,000 read does not cover the ₹6,000, so it waits for the next run.
    [
      "a ₹5,000 balance read leaves the ₹6,000 for the next run",
      5_000,
      "APPROVED",
    ],
  ])(
    "no daily cap: a one-send run whose oldest ₹500 is skipped at its claim sums the rows behind it again (%s)",
    async (_label, balanceRupees, largeStatus) => {
      atTime(TEN_AM_IST);
      await setControls({
        autoApproveLimitPaise: rupees(1_00_000),
        perPayoutCapPaise: null,
        platformDailyCapPaise: null,
      });
      const first = await trustedExpert();
      const small = await approved(first, 500);
      const large = await approved(await trustedExpert(), 6_000);
      await approvedInOrder([small, large]);
      await onlyInTheRun([small, large]);
      createPayout.mockClear();
      vi.mocked(assertPayoutBalance).mockResolvedValueOnce({
        ok: true,
        balancePaise: rupees(balanceRupees),
      });
      // The ₹500's expert is paused after the run's own read of the controls, before its claim.
      mockBeforeControlsRead = {
        skip: 1,
        run: async () => {
          await prisma.$transaction((tx) =>
            pauseExpertPayouts(tx, first, new Date()),
          );
        },
      };

      await processApprovedPayouts({ limit: 1 });

      expect(await status(small)).toBe("APPROVED");
      expect(await status(large)).toBe(largeStatus);
      expect(vi.mocked(assertPayoutBalance)).toHaveBeenLastCalledWith(
        rupees(500),
      );
    },
  );

  it("cap ₹10,000: a ₹9,000 claimed and then paused before its staging gives its place back, and another expert's ₹2,000 goes in the same run", async () => {
    atTime(TEN_AM_IST);
    const already = await sentTodayPaise(prisma, new Date());
    await setControls({
      autoApproveLimitPaise: rupees(1_00_000),
      perPayoutCapPaise: null,
      platformDailyCapPaise: already + rupees(10_000),
    });
    const a = await trustedExpert();
    const nine = await approved(a, 9_000);
    const two = await approved(await trustedExpert(), 2_000);
    await approvedInOrder([nine, two]);
    await onlyInTheRun([nine, two]);
    createPayout.mockClear();
    // The run's read and the ₹9,000's claim pass; A is paused before the ₹9,000's staging reads the pause.
    mockBeforeControlsRead = {
      skip: 2,
      run: async () => {
        await prisma.$transaction((tx) =>
          pauseExpertPayouts(tx, a, new Date()),
        );
      },
    };

    await processApprovedPayouts({});

    expect(await payoutOf(nine)).toMatchObject(RELEASED);
    expect(await status(two)).toBe("PROCESSING");
    expect(createPayout.mock.calls.map(([body]) => body.referenceId)).toEqual([
      two,
    ]);
  });

  it("a ₹6,000 claimed after IST midnight counts on the new day although its send began before it: a ₹5,000 then waits on the ₹10,000 cap", async () => {
    atTime(BEFORE_IST_MIDNIGHT);
    await setControls({
      autoApproveLimitPaise: rupees(1_00_000),
      perPayoutCapPaise: null,
      expertDailyCapPaise: rupees(10_000),
    });
    const a = await trustedExpert();
    const six = await approved(a, 6_000);
    const five = await approved(a, 5_000);
    // The send starts at 23:59:59 IST and its claim is written after midnight.
    mockBeforeControlsRead = {
      skip: 0,
      run: async () => {
        vi.setSystemTime(AFTER_IST_MIDNIGHT);
      },
    };

    expect(await processPayoutById(six)).toMatchObject({ success: true });
    const sent = await payoutOf(six);
    expect(sent.dailyCapAdmittedAt!.getTime()).toBeGreaterThanOrEqual(
      AFTER_IST_MIDNIGHT.getTime(),
    );
    expect(sent.tdsDeductedAt).toEqual(sent.dailyCapAdmittedAt);
    expect(await sentTodayPaise(prisma, new Date(), a)).toBe(rupees(6_000));

    expect(await processPayoutById(five)).toMatchObject({
      skipped: true,
      capWait: { caps: ["EXPERT_DAILY_CAP"] },
    });
    expect(await status(five)).toBe("APPROVED");
  });

  it("the admission instant is the database's clock, not the process's", async () => {
    atTime(TEN_AM_IST);
    const { databaseNow } = await vi.importActual<
      typeof import("../../../lib/payments/payouts/payout-controls")
    >("../../../lib/payments/payouts/payout-controls");
    const [db] = await prisma.$queryRaw<
      Array<{ now: Date }>
    >`SELECT clock_timestamp() AS now`;

    const admitted = await databaseNow(prisma);

    expect(Math.abs(admitted.getTime() - db.now.getTime())).toBeLessThan(
      60_000,
    );
    expect(admitted.getTime()).toBeLessThan(TEN_AM_IST.getTime());
  });

  it("an unstaged claim counts on the IST day of its claim only, and the stuck-payout job's re-arm gives its place back", async () => {
    atTime(BEFORE_IST_MIDNIGHT);
    await setControls({
      autoApproveLimitPaise: rupees(1_00_000),
      perPayoutCapPaise: null,
      expertDailyCapPaise: rupees(10_000),
    });
    const a = await trustedExpert();
    const claimed = await approved(a, 6_000);
    // The process stops between the claim and the staging: the claim is recorded and nothing is staged.
    await prisma.expertPayout.update({
      where: { id: claimed },
      data: { status: "PROCESSING", dailyCapAdmittedAt: new Date() },
    });
    expect(await sentTodayPaise(prisma, new Date(), a)).toBe(rupees(6_000));

    atTime(AFTER_IST_MIDNIGHT);
    expect(await sentTodayPaise(prisma, new Date(), a)).toBe(0);
    const next = await approved(a, 5_000);
    expect(await processPayoutById(next)).toMatchObject({ success: true });

    atTime(new Date(AFTER_IST_MIDNIGHT.getTime() + 2 * DAY_MS));
    mockListable.add(claimed);
    await handleStuckPayouts({ limit: 500 });
    expect(await payoutOf(claimed)).toMatchObject({
      status: "APPROVED",
      dailyCapAdmittedAt: null,
    });
  });

  it("rule: a payout counts once, against the IST day it was admitted; its staged retry on a later day is sent without today's caps and not counted today", async () => {
    atTime(TEN_AM_IST);
    await setControls({
      autoApproveLimitPaise: rupees(1_00_000),
      perPayoutCapPaise: null,
      expertDailyCapPaise: rupees(10_000),
    });
    const a = await trustedExpert();
    expect(await processPayoutById(await approved(a, 9_000))).toMatchObject({
      success: true,
    });
    const staged = await approved(a, 6_000);
    const yesterday = new Date(Date.now() - DAY_MS);
    await prisma.expertPayout.update({
      where: { id: staged },
      data: {
        status: "PROCESSING",
        netAmountPaise: BigInt(rupees(6_000)),
        tdsAmountPaise: BigInt(0),
        tdsDeductedAt: yesterday,
        debitAccountHash: debitAccountFingerprint(),
      },
    });
    await prisma.$executeRaw`UPDATE "ExpertPayout" p SET "sentFundAccountId" = acc."razorpayFundAccId" FROM "PayoutAccount" acc WHERE acc.id = p."payoutAccountId" AND p.id = ${staged}`;
    await prisma.$executeRaw`UPDATE "PayoutAccount" SET "updatedAt" = ${new Date(Date.now() - 2 * DAY_MS)} WHERE "expertProfileId" = ${a}`;
    createPayout.mockClear();

    const retry = await retryStagedExpertPayout(
      staged,
      createRunFailureReporter("payments"),
    );

    expect(retry).toMatchObject({ kind: "sent" });
    expect(createPayout.mock.calls.map(([body]) => body.referenceId)).toEqual([
      staged,
    ]);
    expect(await sentTodayPaise(prisma, new Date(), a)).toBe(rupees(9_000));
  });

  it("the stuck-payout run reports once the staged payouts admitted on an earlier day that it sent today", async () => {
    atTime(TEN_AM_IST);
    await setControls({
      autoApproveLimitPaise: rupees(1_00_000),
      perPayoutCapPaise: null,
      expertDailyCapPaise: rupees(10_000),
    });
    const yesterday = new Date(Date.now() - DAY_MS);
    const twoDaysAgo = new Date(Date.now() - 2 * DAY_MS);
    const staged: string[] = [];
    for (const amount of [6_000, 4_000]) {
      const cp = await trustedExpert();
      const id = await approved(cp, amount);
      await prisma.expertPayout.update({
        where: { id },
        data: {
          status: "PROCESSING",
          netAmountPaise: BigInt(rupees(amount)),
          tdsAmountPaise: BigInt(0),
          tdsDeductedAt: yesterday,
          debitAccountHash: debitAccountFingerprint(),
        },
      });
      await prisma.$executeRaw`UPDATE "ExpertPayout" p SET "sentFundAccountId" = acc."razorpayFundAccId", "updatedAt" = ${twoDaysAgo} FROM "PayoutAccount" acc WHERE acc.id = p."payoutAccountId" AND p.id = ${id}`;
      await prisma.$executeRaw`UPDATE "PayoutAccount" SET "updatedAt" = ${twoDaysAgo} WHERE "expertProfileId" = ${cp}`;
      mockListable.add(id);
      staged.push(id);
    }
    createPayout.mockClear();

    const run = await handleStuckPayouts({ limit: 500 });

    expect(
      createPayout.mock.calls.map(([body]) => body.referenceId).sort(),
    ).toEqual([...staged].sort());
    expect(run.notice).toBe(
      `2 payout(s) admitted on an earlier day were sent today: ${formatNotificationMoney(rupees(10_000), "INR")}`,
    );
  });
});

describe("the stop switch", () => {
  async function seedOrg() {
    const org = await prisma.organization.create({
      data: { name: "Host org", slug: `db-tier-${randomUUID()}` },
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
        verifiedAt: new Date(Date.now() - 30 * DAY_MS),
      },
    });
    return { orgId: org.id, accountId: account.id };
  }

  async function orgEarning(orgId: string, orgPayoutId: string | null) {
    const payment = await prisma.payment.create({
      data: {
        amountPaise: BigInt(50_000),
        originalAmountPaise: BigInt(50_000),
        paymentMethod: "CARD",
        paymentIntent: `order_dbtier_${randomUUID()}`,
        paymentGateway: "RAZORPAY",
        paymentStatus: "SUCCEEDED",
        userId: buyerId,
        isMockPayment: true,
        legs: { create: [{ source: "CARD", amountPaise: BigInt(50_000) }] },
        expiresAt: null,
      },
    });
    await prisma.organizationEarnings.create({
      data: {
        organizationId: orgId,
        paymentId: payment.id,
        grossAmountPaise: BigInt(50_000),
        platformFeePaise: BigInt(10_000),
        orgSharePaise: BigInt(40_000),
        expertSharePaise: BigInt(0),
        status: orgPayoutId ? "BATCHED" : "READY",
        orgPayoutId,
        holdUntilAt: null,
        createdAt: new Date(Date.now() - DAY_MS),
      },
    });
  }

  /** Stop as its door runs it: the switch, then the payouts already on their way, in one read-committed transaction. */
  const stop = () =>
    prisma.$transaction(async (tx) => {
      await setPayoutsStopped(tx, true);
      return payoutsOnTheirWay(tx);
    });
  const resume = () =>
    prisma.$transaction((tx) => setPayoutsStopped(tx, false));
  const orgPayoutOf = (id: string) =>
    prisma.organizationPayout.findUniqueOrThrow({ where: { id } });

  /** An approved ₹1,000 payout of an established expert, ready to send. */
  async function readyToSend() {
    const cp = await seedExpert();
    await earlierPayout(cp, 2_000, "COMPLETED");
    await earning(cp, 1_000);
    const payout = await mint(cp);
    expect(payout.status).toBe("APPROVED");
    return { cp, id: payout.id };
  }

  /** A ₹1,000 payout staged yesterday whose first answer was lost: the stuck-payout job retries it in place. */
  async function stagedYesterday() {
    const { cp, id } = await readyToSend();
    await prisma.expertPayout.update({
      where: { id },
      data: {
        status: "PROCESSING",
        netAmountPaise: BigInt(rupees(1_000)),
        tdsAmountPaise: BigInt(0),
        tdsDeductedAt: new Date(Date.now() - DAY_MS),
        debitAccountHash: debitAccountFingerprint(),
      },
    });
    await prisma.$executeRaw`UPDATE "ExpertPayout" p SET "sentFundAccountId" = acc."razorpayFundAccId" FROM "PayoutAccount" acc WHERE acc.id = p."payoutAccountId" AND p.id = ${id}`;
    await prisma.$executeRaw`UPDATE "PayoutAccount" SET "updatedAt" = ${new Date(Date.now() - 2 * DAY_MS)} WHERE "expertProfileId" = ${cp}`;
    return { cp, id };
  }

  /** An organisation payout of ₹400, approved, or staged yesterday for a retry in place. */
  async function orgPayout(staged: boolean) {
    const { orgId, accountId } = await seedOrg();
    const account = await prisma.organizationPayoutAccount.findUniqueOrThrow({
      where: { id: accountId },
    });
    const payout = await prisma.organizationPayout.create({
      data: {
        organizationId: orgId,
        orgPayoutAccountId: accountId,
        amountPaise: BigInt(40_000),
        netPayoutPaise: BigInt(40_000),
        grossRevenuePaise: BigInt(50_000),
        platformFeePaise: BigInt(10_000),
        status: staged ? "PROCESSING" : "APPROVED",
        paymentGateway: "RAZORPAY",
        periodStart: new Date(Date.now() - 3 * DAY_MS),
        periodEnd: new Date(Date.now() - 2 * DAY_MS),
        idempotencyKey: `dbtier_${randomUUID()}`,
        ...(staged
          ? {
              tdsDeductedAt: new Date(Date.now() - DAY_MS),
              debitAccountHash: debitAccountFingerprint(),
              sentFundAccountId: account.razorpayFundAccountId,
            }
          : {}),
      },
    });
    await orgEarning(orgId, payout.id);
    await prisma.$executeRaw`UPDATE "OrganizationPayoutAccount" SET "updatedAt" = ${new Date(Date.now() - 2 * DAY_MS)} WHERE id = ${accountId}`;
    return payout.id;
  }

  /** Stop commits after a send's last gate read and before its gateway request. */
  const stopAtTheSendBoundary = () => {
    mockAtSendBoundary = async () => {
      await prisma.$transaction((tx) => setPayoutsStopped(tx, true));
    };
  };

  it("Stop committed after an expert payout's staging and before its request: nothing is sent, and it goes after resume", async () => {
    const { id } = await readyToSend();
    stopAtTheSendBoundary();

    expect(await processPayoutById(id)).toMatchObject({ skipped: true });

    expect(createPayout).not.toHaveBeenCalled();
    expect(await payoutOf(id)).toMatchObject(RELEASED);
    await resume();
    expect(await processPayoutById(id)).toMatchObject({ success: true });
    expect(createPayout.mock.calls.map(([body]) => body.referenceId)).toEqual([
      id,
    ]);
  });

  it("Stop committed during an expert payout's retry in place: nothing is sent and the attempt is handed back", async () => {
    const { id } = await stagedYesterday();
    stopAtTheSendBoundary();

    const retry = await retryStagedExpertPayout(
      id,
      createRunFailureReporter("payments"),
    );

    expect(retry).toMatchObject({ kind: "held", hold: "PLATFORM_HOLD" });
    expect(createPayout).not.toHaveBeenCalled();
    expect(await payoutOf(id)).toMatchObject({
      status: "PROCESSING",
      retryCount: 0,
      sendStartedAt: null,
    });
  });

  it("Stop committed after an organisation payout's dating and before its request: nothing is sent", async () => {
    const id = await orgPayout(false);
    stopAtTheSendBoundary();

    expect(await processOrgPayout(id)).toMatchObject({
      status: "PROCESSING",
      submittedToGateway: false,
    });

    expect(createPayout).not.toHaveBeenCalled();
    expect(await orgPayoutOf(id)).toMatchObject({
      status: "PROCESSING",
      tdsDeductedAt: expect.any(Date),
      sendStartedAt: null,
    });
  });

  it("Stop committed during an organisation payout's retry in place: nothing is sent and the attempt is handed back", async () => {
    const id = await orgPayout(true);
    stopAtTheSendBoundary();

    expect(await retryStagedOrgPayout(id)).toMatchObject({
      kind: "held",
      hold: "PLATFORM_HOLD",
    });

    expect(createPayout).not.toHaveBeenCalled();
    expect(await orgPayoutOf(id)).toMatchObject({
      status: "PROCESSING",
      retryCount: 0,
      sendStartedAt: null,
    });
  });

  /** A connection the test holds, and a wait for a backend to queue behind `pid`'s locks, or behind one that does. */
  async function holder() {
    const client = new Client({ connectionString: process.env.DATABASE_URL });
    await client.connect();
    const waitFor = async (sql: string, args: unknown[], what: string) => {
      for (let i = 0; i < 1_000; i += 1) {
        // The activity view is cached per transaction, and the holder's transaction may be open on this client.
        await client.query("SELECT pg_stat_clear_snapshot()");
        if ((await client.query(sql, args)).rows.length > 0) return;
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      throw new Error(`nothing came to wait: ${what}`);
    };
    return {
      client,
      queuesBehind: (pid: number, what: string) =>
        waitFor(
          "SELECT pid FROM pg_stat_activity WHERE $1::int = ANY(pg_blocking_pids(pid))",
          [pid],
          what,
        ),
      queuesTwoBehind: (pid: number, what: string) =>
        waitFor(
          `SELECT s.pid FROM pg_stat_activity s, pg_stat_activity m
           WHERE $1::int = ANY(pg_blocking_pids(m.pid)) AND m.pid = ANY(pg_blocking_pids(s.pid))`,
          [pid],
          what,
        ),
      end: () => client.end(),
    };
  }

  /** Stop committed on its own connection and held open until the test lets it commit. */
  async function holdStop() {
    let commit!: () => void;
    const held = new Promise<void>((resolve) => {
      commit = resolve;
    });
    let locked!: (pid: number) => void;
    const pid = new Promise<number>((resolve) => {
      locked = resolve;
    });
    const done = prisma.$transaction(
      async (tx) => {
        const [row] = await tx.$queryRaw<
          Array<{ pid: number }>
        >`SELECT pg_backend_pid() AS pid`;
        await setPayoutsStopped(tx, true);
        locked(row.pid);
        await held;
      },
      { timeout: 30_000 },
    );
    return { pid: await pid, commit, done };
  }

  it.each([
    ["the batch", async (cp: string) => createPayoutBatch([cp])],
    ["Get paid now", async (cp: string) => createInstantPayout(cp)],
  ])(
    "a mint that starts while Stop commits waits for it and creates no payout: %s",
    async (_door, mintFor) => {
      const cp = await seedExpert();
      await earlierPayout(cp, 2_000, "COMPLETED");
      await earning(cp, 1_000);
      const watch = await holder();
      const stopping = await holdStop();
      try {
        const minting = mintFor(cp).then(
          () => null,
          (e: unknown) => e,
        );
        await watch.queuesBehind(stopping.pid, "the mint behind Stop");
        stopping.commit();
        await stopping.done;

        expect(await minting).toMatchObject({ httpStatus: 409 });
        expect(
          await prisma.expertPayout.count({
            where: {
              expertProfileId: cp,
              status: { in: ["PENDING", "APPROVED"] },
            },
          }),
        ).toBe(0);
      } finally {
        stopping.commit();
        await watch.end();
      }
    },
  );

  it("an organisation mint that starts while Stop commits waits for it and creates no payout", async () => {
    const { orgId } = await seedOrg();
    await orgEarning(orgId, null);
    const watch = await holder();
    const stopping = await holdStop();
    try {
      const minting = createOrgPayoutBatch(
        orgId,
        new Date(Date.now() - 10 * DAY_MS),
        new Date(),
      ).then(
        () => null,
        (e: unknown) => e,
      );
      await watch.queuesBehind(
        stopping.pid,
        "the organisation mint behind Stop",
      );
      stopping.commit();
      await stopping.done;

      expect(await minting).toBeInstanceOf(PayoutCreationStoppedError);
      expect(
        await prisma.organizationPayout.count({
          where: { organizationId: orgId },
        }),
      ).toBe(0);
    } finally {
      stopping.commit();
      await watch.end();
    }
  });

  it("Stop racing a send's start, Stop first: the start waits for Stop and sends nothing", async () => {
    const { id } = await readyToSend();
    const watch = await holder();
    let commitStop!: () => void;
    const stopHeld = new Promise<void>((resolve) => {
      commitStop = resolve;
    });
    let stopPid!: number;
    let stopLocked!: () => void;
    const locked = new Promise<void>((resolve) => {
      stopLocked = resolve;
    });
    try {
      const stopping = prisma.$transaction(
        async (tx) => {
          [{ pid: stopPid }] = await tx.$queryRaw<
            Array<{ pid: number }>
          >`SELECT pg_backend_pid() AS pid`;
          await setPayoutsStopped(tx, true);
          stopLocked();
          await stopHeld;
          return payoutsOnTheirWay(tx);
        },
        { timeout: 30_000 },
      );
      await locked;
      const sending = processPayoutById(id);
      await watch.queuesBehind(stopPid, "the send's start behind Stop");
      commitStop();
      const listed = await stopping;

      expect(await sending).toMatchObject({ skipped: true });
      expect(createPayout).not.toHaveBeenCalled();
      expect(listed.expertPayoutIds).not.toContain(id);
    } finally {
      commitStop();
      await watch.end();
    }
  });

  it("Stop racing a send's start, the start first: Stop waits for it and lists it, and the last check before the request then holds it", async () => {
    const { cp, id } = await readyToSend();
    const watch = await holder();
    const { rows } = await watch.client.query<{ pid: number }>(
      "SELECT pg_backend_pid() AS pid",
    );
    const holderPid = rows[0].pid;
    await watch.client.query("BEGIN");
    try {
      // The test holds the expert row as a pause's write does; the start holds the send-start lock and waits for it.
      await watch.client.query(
        `SELECT 1 FROM "ExpertProfile" WHERE id = $1 FOR NO KEY UPDATE`,
        [cp],
      );
      let stopReturned!: () => void;
      const stopDone = new Promise<void>((resolve) => {
        stopReturned = resolve;
      });
      // The worker reaches its request only after Stop has returned.
      mockBeforeRequest = () => stopDone;
      const sending = processPayoutById(id);
      await watch.queuesBehind(holderPid, "the send's start behind the row");
      const stopping = stop().finally(stopReturned);
      await watch.queuesTwoBehind(holderPid, "Stop behind the send's start");
      await watch.client.query("COMMIT");

      const listed = await stopping;
      expect(await sending).toMatchObject({ skipped: true });
      expect(createPayout).not.toHaveBeenCalled();
      // Stop names the payouts that were starting; this one did not go.
      expect(listed.expertPayoutIds).toContain(id);
      expect(listed.notice).toMatch(/on (its|their) way to the bank/);
      expect(await payoutOf(id)).toMatchObject(RELEASED);
    } finally {
      await watch.client.query("ROLLBACK").catch(() => undefined);
      await watch.end();
    }
  });

  /** The worker is held after its send-start mark commits; Stop commits and returns; then the worker goes on. */
  const stopAfterTheMark = () => {
    mockBeforeRequest = async () => {
      await stop();
    };
  };

  it("Stop returning after an expert payout's start mark: the last check before the request sends nothing, and the payout waits APPROVED", async () => {
    const { id } = await readyToSend();
    stopAfterTheMark();

    expect(await processPayoutById(id)).toMatchObject({ skipped: true });

    expect(createPayout).not.toHaveBeenCalled();
    expect(await payoutOf(id)).toMatchObject(RELEASED);
  });

  it("Stop returning after an expert payout's retry marked its attempt: nothing is sent and the attempt is handed back", async () => {
    const { id } = await stagedYesterday();
    stopAfterTheMark();

    expect(
      await retryStagedExpertPayout(id, createRunFailureReporter("payments")),
    ).toMatchObject({ kind: "held", hold: "PLATFORM_HOLD" });
    expect(createPayout).not.toHaveBeenCalled();
    expect(await payoutOf(id)).toMatchObject({
      status: "PROCESSING",
      retryCount: 0,
      sendStartedAt: null,
    });
  });

  it("Stop returning after an organisation payout's start mark: nothing is sent and the payout stays for the stuck-payout job", async () => {
    const id = await orgPayout(false);
    stopAfterTheMark();

    expect(await processOrgPayout(id)).toMatchObject({
      status: "PROCESSING",
      submittedToGateway: false,
    });
    expect(createPayout).not.toHaveBeenCalled();
    expect(await orgPayoutOf(id)).toMatchObject({
      status: "PROCESSING",
      gatewayPayoutId: null,
      sendStartedAt: null,
    });
  });

  it("Stop returning after an organisation payout's retry marked its attempt: nothing is sent and the attempt is handed back", async () => {
    const id = await orgPayout(true);
    stopAfterTheMark();

    expect(await retryStagedOrgPayout(id)).toMatchObject({
      kind: "held",
      hold: "PLATFORM_HOLD",
    });
    expect(createPayout).not.toHaveBeenCalled();
    expect(await orgPayoutOf(id)).toMatchObject({
      status: "PROCESSING",
      retryCount: 0,
      sendStartedAt: null,
    });
  });

  /** A brake that can make a staged payout's destination unpayable: the account's freeze, on either rail. */
  // Async, so the write is sent when called: a Prisma query alone waits until it is awaited.
  const freezeExpertAccount = async (cp: string) => {
    await prisma.payoutAccount.updateMany({
      where: { expertProfileId: cp },
      data: { payoutsFrozenAt: new Date() },
    });
  };
  const freezeOrgAccountOf = async (orgPayoutId: string) => {
    const { organizationId } = await orgPayoutOf(orgPayoutId);
    await prisma.organizationPayoutAccount.updateMany({
      where: { organizationId },
      data: { payoutsFrozenAt: new Date() },
    });
  };

  it("a freeze committed after an expert payout's staging and before its request: nothing is sent", async () => {
    const { cp, id } = await readyToSend();
    mockAtSendBoundary = async () => {
      await freezeExpertAccount(cp);
    };

    expect(await processPayoutById(id)).toMatchObject({ skipped: true });

    expect(createPayout).not.toHaveBeenCalled();
    expect(await payoutOf(id)).toMatchObject(RELEASED);
  });

  it("a freeze committed during an expert payout's retry in place: nothing is sent and the attempt is handed back", async () => {
    const { cp, id } = await stagedYesterday();
    mockAtSendBoundary = async () => {
      await freezeExpertAccount(cp);
    };

    expect(
      await retryStagedExpertPayout(id, createRunFailureReporter("payments")),
    ).toMatchObject({ kind: "held", hold: "DESTINATION_CHANGED" });
    expect(createPayout).not.toHaveBeenCalled();
    expect(await payoutOf(id)).toMatchObject({
      retryCount: 0,
      sendStartedAt: null,
    });
  });

  it("a freeze committed after an organisation payout's dating and before its request: nothing is sent", async () => {
    const id = await orgPayout(false);
    mockAtSendBoundary = async () => {
      await freezeOrgAccountOf(id);
    };

    expect(await processOrgPayout(id)).toMatchObject({
      status: "PROCESSING",
      submittedToGateway: false,
    });
    expect(createPayout).not.toHaveBeenCalled();
    expect(await orgPayoutOf(id)).toMatchObject({ sendStartedAt: null });
  });

  it("a freeze committed during an organisation payout's retry in place: nothing is sent and the attempt is handed back", async () => {
    const id = await orgPayout(true);
    mockAtSendBoundary = async () => {
      await freezeOrgAccountOf(id);
    };

    expect(await retryStagedOrgPayout(id)).toMatchObject({
      kind: "held",
      hold: "DESTINATION_CHANGED",
    });
    expect(createPayout).not.toHaveBeenCalled();
    expect(await orgPayoutOf(id)).toMatchObject({
      retryCount: 0,
      sendStartedAt: null,
    });
  });

  it("the send's start first: the payout is sent and a freeze of its account waits behind the short step", async () => {
    const { cp, id } = await readyToSend();
    const watch = await holder();
    const { rows } = await watch.client.query<{ pid: number }>(
      "SELECT pg_backend_pid() AS pid",
    );
    const holderPid = rows[0].pid;
    try {
      // After the staging the test holds the payout row, so the start holds the account rows' share lock and waits at its own write.
      mockBeforeMark = async () => {
        await watch.client.query("BEGIN");
        await watch.client.query(
          `SELECT 1 FROM "ExpertPayout" WHERE id = $1 FOR UPDATE`,
          [id],
        );
      };
      const sending = processPayoutById(id);
      await watch.queuesBehind(holderPid, "the send's start behind the row");
      const freezing = freezeExpertAccount(cp);
      await watch.queuesTwoBehind(
        holderPid,
        "the freeze behind the send's start",
      );
      await watch.client.query("ROLLBACK");

      expect(await sending).toMatchObject({ success: true });
      await freezing;
      expect(createPayout.mock.calls.map(([body]) => body.referenceId)).toEqual(
        [id],
      );
    } finally {
      await watch.client.query("ROLLBACK").catch(() => undefined);
      await watch.end();
    }
  });

  it("an account change holding the expert row while a send starts: the start waits behind it and neither aborts", async () => {
    const { cp, id } = await readyToSend();
    const watch = await holder();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let changePid!: (pid: number) => void;
    const pid = new Promise<number>((resolve) => {
      changePid = resolve;
    });
    let changing!: Promise<void>;
    try {
      // After the staging, the account change takes its own order: the expert row, then the expert's account rows.
      mockBeforeMark = async () => {
        changing = prisma.$transaction(
          async (tx) => {
            const [row] = await tx.$queryRaw<
              Array<{ pid: number }>
            >`SELECT pg_backend_pid() AS pid`;
            await lockExpertPayoutDefault(tx, cp);
            changePid(row.pid);
            await gate;
            await tx.payoutAccount.updateMany({
              where: { expertProfileId: cp },
              data: { isDefault: true },
            });
          },
          { timeout: 30_000 },
        );
        await pid;
      };
      const sending = processPayoutById(id);
      await watch.queuesBehind(await pid, "the send's start behind the change");
      release();

      await expect(changing).resolves.toBeUndefined();
      expect(await sending).toMatchObject({ success: true });
      expect(createPayout.mock.calls.map(([body]) => body.referenceId)).toEqual(
        [id],
      );
    } finally {
      release();
      await watch.end();
    }
  });

  it("a send's start that aborts as a deadlock after its retries sends nothing and never fails the payout", async () => {
    const { id } = await readyToSend();
    mockMarkAborts = true;

    expect(await processPayoutById(id)).toMatchObject({ skipped: true });

    expect(createPayout).not.toHaveBeenCalled();
    expect(await payoutOf(id)).toMatchObject(RELEASED);
    expect(
      await prisma.expertEarnings.count({
        where: { payoutId: id, status: "BATCHED" },
      }),
    ).toBeGreaterThan(0);
  });

  describe("a database error before the gateway call", () => {
    const dropped = async () => {
      throw new Error("Connection terminated unexpectedly");
    };
    const noticesOf = (payoutId: string) =>
      prisma.notificationOutbox.count({
        where: { entityRef: { startsWith: `consultantPayout:${payoutId}` } },
      });
    const reportsOf = (op: string) =>
      reportSentryError.mock.calls.filter(([, opts]) => opts?.op === op);

    /** Approved by the same person, earnings still claimed, no failure recorded and nobody told. */
    async function expectStillApproved(
      before: Awaited<ReturnType<typeof payoutOf>>,
    ) {
      expect(await payoutOf(before.id)).toMatchObject({
        ...RELEASED,
        approvedBy: before.approvedBy,
        idempotencyKey: before.idempotencyKey,
        retryCount: before.retryCount,
        failureReason: null,
        failedAt: null,
      });
      expect(
        await prisma.expertEarnings.count({
          where: { payoutId: before.id, status: "BATCHED" },
        }),
      ).toBe(1);
      expect(await noticesOf(before.id)).toBe(0);
    }

    it.each([
      [
        "while the payout is staged",
        () => {
          mockAtSendBoundary = dropped;
        },
      ],
      [
        "after its staging and before its start mark",
        () => {
          mockBeforeMark = dropped;
        },
      ],
      [
        "at the staging's read of the stop switch",
        () => {
          mockBeforeControlsRead = { skip: 1, run: dropped };
        },
      ],
    ])(
      "%s: the payout stays approved and the next run sends it once",
      async (_when, breakIt) => {
        const { cp, id } = await readyToSend();
        const before = await payoutOf(id);
        breakIt();

        expect(await processPayoutById(id)).toMatchObject({
          success: false,
          skipped: true,
        });

        expect(createPayout).not.toHaveBeenCalled();
        await expectStillApproved(before);

        expect(await processPayoutById(id)).toMatchObject({ success: true });
        expect(await processPayoutById(id)).toBeNull();
        expect(
          createPayout.mock.calls.map(([body]) => [
            body.referenceId,
            body.idempotencyKey,
          ]),
        ).toEqual([[id, before.idempotencyKey]]);
        // The earlier completed payout and this one: no new mint replaced it.
        expect(
          await prisma.expertPayout.count({ where: { expertProfileId: cp } }),
        ).toBe(2);
      },
    );

    it("one run reports two payouts it could not prepare once, and stops for neither", async () => {
      const first = await readyToSend();
      const second = await readyToSend();
      await prisma.expertPayout.updateMany({
        where: { status: "APPROVED", id: { notIn: [first.id, second.id] } },
        data: { retryCount: 3 },
      });
      mockAtSendBoundary = async () => {
        mockAtSendBoundary = dropped;
        await dropped();
      };

      await processApprovedPayouts({ limit: 200 });

      expect((await payoutOf(first.id)).status).toBe("APPROVED");
      expect((await payoutOf(second.id)).status).toBe("APPROVED");
      const reports = reportsOf("payout.not-prepared");
      expect(reports).toHaveLength(1);
      expect(reports[0][1].extra.count).toBe(2);
    });

    it("whose start mark committed without its reply: the claim is kept, and the stuck-payout retry sends it once under its key", async () => {
      const { id } = await readyToSend();
      const { idempotencyKey } = await payoutOf(id);
      mockMarkReplyLost = true;

      await processPayoutById(id);

      expect(createPayout).not.toHaveBeenCalled();
      expect(await payoutOf(id)).toMatchObject({
        status: "PROCESSING",
        sendStartedAt: expect.any(Date),
        failureReason: null,
      });
      expect(await noticesOf(id)).toBe(0);
      // Another run cannot claim it while it is marked.
      expect(await processPayoutById(id)).toBeNull();

      expect(
        await retryStagedExpertPayout(id, createRunFailureReporter("payments")),
      ).toMatchObject({ kind: "sent" });
      expect(
        createPayout.mock.calls.map(([body]) => body.idempotencyKey),
      ).toEqual([idempotencyKey]);
    });

    it("never releases a claim a later run took: the error of the first run leaves the second run's claim alone", async () => {
      const { id } = await readyToSend();
      const laterClaim = new Date(Date.now() + 60_000);
      mockBeforeMark = async () => {
        await prisma.expertPayout.updateMany({
          where: { id, status: "PROCESSING" },
          data: { dailyCapAdmittedAt: laterClaim },
        });
        await dropped();
      };

      await processPayoutById(id);

      expect(await payoutOf(id)).toMatchObject({
        status: "PROCESSING",
        dailyCapAdmittedAt: laterClaim,
      });
    });

    it("two organisation payouts: both stay claimed with their earnings, one report, and the stuck-payout retry sends each once", async () => {
      const ids = [await orgPayout(false), await orgPayout(false)];
      await prisma.organizationPayout.updateMany({
        where: { status: "APPROVED", id: { notIn: ids } },
        data: { platformHeldAt: new Date() },
      });
      mockAtSendBoundary = async () => {
        mockAtSendBoundary = dropped;
        await dropped();
      };

      const run = await processPendingOrgPayouts({ limit: 2 });

      // The run's own re-drive may add errors for another suite's rows.
      expect(
        run.errors.filter((e) => ids.some((id) => e.includes(id))),
      ).toHaveLength(2);
      expect(createPayout).not.toHaveBeenCalled();
      for (const id of ids) {
        expect(await orgPayoutOf(id)).toMatchObject({
          status: "PROCESSING",
          sendStartedAt: null,
          failureReason: null,
        });
        expect(
          await prisma.organizationEarnings.count({
            where: { orgPayoutId: id, status: "BATCHED" },
          }),
        ).toBe(1);
      }
      expect(
        reportSentryError.mock.calls.filter(([err]) =>
          String(err).includes("Connection terminated"),
        ),
      ).toHaveLength(1);

      for (const id of ids) {
        expect(await retryStagedOrgPayout(id)).toMatchObject({ kind: "sent" });
      }
      expect(
        createPayout.mock.calls.map(([body]) => body.referenceId).sort(),
      ).toEqual([...ids].sort());
    });
  });

  it("mints nothing on either rail, holds APPROVED payouts on both rails at the claim, and rejects nothing", async () => {
    const cp = await seedExpert();
    await earlierPayout(cp, 2_000, "COMPLETED");
    await earning(cp, 1_000);
    const approvedPayout = await mint(cp);
    expect(approvedPayout.status).toBe("APPROVED");
    const firstTimer = await seedExpert();
    await earning(firstTimer, 1_000);
    const pending = await mint(firstTimer);
    expect(pending.status).toBe("PENDING");
    const waiting = await seedExpert();
    await earlierPayout(waiting, 2_000, "COMPLETED");
    await earning(waiting, 900);

    const { orgId, accountId } = await seedOrg();
    await orgEarning(orgId, null);
    const approvedOrg = await prisma.organizationPayout.create({
      data: {
        organizationId: orgId,
        orgPayoutAccountId: accountId,
        amountPaise: BigInt(40_000),
        netPayoutPaise: BigInt(40_000),
        grossRevenuePaise: BigInt(50_000),
        platformFeePaise: BigInt(10_000),
        status: "APPROVED",
        paymentGateway: "RAZORPAY",
        periodStart: new Date(Date.now() - 3 * DAY_MS),
        periodEnd: new Date(Date.now() - 2 * DAY_MS),
        idempotencyKey: `dbtier_${randomUUID()}`,
      },
    });
    await orgEarning(orgId, approvedOrg.id);

    await prisma.$transaction((tx) => setPayoutsStopped(tx, true));

    const slice = await createPayoutBatchSlice({ limit: 500 });
    expect(slice).toMatchObject({ minted: 0, stopped: true });
    await expect(createPayoutBatch([waiting])).rejects.toBeInstanceOf(
      PayoutCreationStoppedError,
    );
    await expect(createInstantPayout(waiting)).rejects.toMatchObject({
      code: "PAYOUTS_PAUSED",
      httpStatus: 409,
      userMessage:
        "Payouts are paused at the moment. Your balance is unchanged. Contact support if you have a question.",
    });
    await expect(
      createOrgPayoutBatch(
        orgId,
        new Date(Date.now() - 10 * DAY_MS),
        new Date(),
      ),
    ).rejects.toBeInstanceOf(PayoutCreationStoppedError);
    expect(
      await prisma.expertPayout.count({ where: { expertProfileId: waiting } }),
    ).toBe(1);

    expect(await processPayoutById(approvedPayout.id)).toMatchObject({
      skipped: true,
    });
    await processOrgPayout(approvedOrg.id);
    expect(createPayout).not.toHaveBeenCalled();
    expect((await payoutOf(approvedPayout.id)).status).toBe("APPROVED");
    expect(
      (
        await prisma.organizationPayout.findUniqueOrThrow({
          where: { id: approvedOrg.id },
        })
      ).status,
    ).toBe("APPROVED");

    // A PENDING payout may still be approved while stopped, and nothing was rejected.
    expect((await payoutOf(pending.id)).status).toBe("PENDING");
    await approvePayout(pending.id, adminId);
    expect((await payoutOf(pending.id)).status).toBe("APPROVED");

    await prisma.$transaction((tx) => setPayoutsStopped(tx, false));
    expect(await processPayoutById(approvedPayout.id)).toMatchObject({
      success: true,
    });
    await processOrgPayout(approvedOrg.id);
    expect(createPayout.mock.calls.map(([body]) => body.referenceId)).toEqual(
      expect.arrayContaining([approvedPayout.id, approvedOrg.id]),
    );
  });
});

describe("what a payee can tell", () => {
  /** The refusal as the payee's request, or its preview, answers it: code, status, sentence and context. */
  const refusalOf = async (asked: Promise<unknown>) => {
    const err = await asked.then(
      () => null,
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(InstantPayoutError);
    const refusal = err as InstantPayoutError;
    return {
      code: refusal.code,
      httpStatus: refusal.httpStatus,
      userMessage: refusal.userMessage,
      message: refusal.message,
      reason: refusal.reason,
      context: refusal.context,
    };
  };

  it("Get paid now and its preview answer a stop and a pause of the same expert identically", async () => {
    const cp = await seedExpert();
    await earlierPayout(cp, 2_000, "COMPLETED");
    await earning(cp, 1_000);
    const at = new Date();

    await prisma.$transaction((tx) => setPayoutsStopped(tx, true));
    const stopped = {
      refusal: await refusalOf(createInstantPayout(cp)),
      preview: await refusalOf(previewInstantPayout(cp, at)),
    };
    await prisma.$transaction((tx) => setPayoutsStopped(tx, false));

    await prisma.$transaction((tx) => pauseExpertPayouts(tx, cp, new Date()));
    const paused = {
      refusal: await refusalOf(createInstantPayout(cp)),
      preview: await refusalOf(previewInstantPayout(cp, at)),
    };
    await prisma.$transaction((tx) => resumeExpertPayouts(tx, cp));

    expect(stopped).toEqual(paused);
    expect(paused.preview).toEqual(paused.refusal);
    expect(paused.refusal).toMatchObject({
      code: "PAYOUTS_PAUSED",
      httpStatus: 409,
    });
    expect(
      await prisma.expertPayout.count({ where: { expertProfileId: cp } }),
    ).toBe(1);
  });

  it("₹3,000, ₹1,500 and ₹1,000 under a ₹5,000 cap: preview and request both name ₹4,500 now and ₹1,000 later, priced on ₹4,500", async () => {
    await setControls({
      autoApproveLimitPaise: rupees(5_000),
      perPayoutCapPaise: rupees(5_000),
    });
    const cp = await seedExpert();
    await earlierPayout(cp, 5_000, "COMPLETED");
    await earning(cp, 3_000, { ageMinutes: 30 });
    await earning(cp, 1_500, { ageMinutes: 20 });
    await earning(cp, 1_000, { ageMinutes: 10 });

    const preview = await previewInstantPayout(cp);
    const outcome = await createInstantPayout(cp);

    expect(preview).toMatchObject({
      payoutPaise: rupees(4_500),
      laterPaise: rupees(1_000),
      awaitingApproval: false,
    });
    expect(outcome).toEqual({
      payoutId: expect.any(String),
      amountPaise: preview.payoutPaise,
      awaitingApproval: preview.awaitingApproval,
      status: "SENDING",
      sendingPaise: preview.netPaise,
    });
    expect(await payoutOf(outcome.payoutId)).toMatchObject({
      tdsAmountPaise: preview.tdsEstimatePaise,
      netAmountPaise: preview.netPaise,
    });
  });

  it("a first payout: the preview and the request both say a person checks it, and neither says why", async () => {
    const cp = await seedExpert();
    await earning(cp, 1_000);

    const preview = await previewInstantPayout(cp);
    const outcome = await createInstantPayout(cp);

    expect(preview).toMatchObject({
      payoutPaise: rupees(1_000),
      awaitingApproval: true,
    });
    expect(outcome).toEqual({
      payoutId: expect.any(String),
      amountPaise: preview.payoutPaise,
      awaitingApproval: true,
      status: "AWAITING_APPROVAL",
      sendingPaise: null,
    });
    expect(JSON.stringify(preview)).not.toMatch(/FIRST_PAYOUT|GATE/);
  });

  it("a ₹4,500 transfer the bank rejects after its send started answers NOT_SENT, and its earning is READY again", async () => {
    await setControls({
      autoApproveLimitPaise: rupees(5_000),
      perPayoutCapPaise: rupees(5_000),
    });
    const cp = await seedExpert();
    await earlierPayout(cp, 5_000, "COMPLETED");
    const ready = await earning(cp, 4_500);
    createPayout.mockRejectedValueOnce(
      Object.assign(new Error("The fund account is invalid"), {
        statusCode: 400,
      }),
    );

    const outcome = await createInstantPayout(cp);

    expect(outcome).toMatchObject({ status: "NOT_SENT", sendingPaise: null });
    expect(await payoutOf(outcome.payoutId)).toMatchObject({
      status: "FAILED",
      sendStartedAt: expect.any(Date),
    });
    expect(
      await prisma.expertEarnings.findUniqueOrThrow({
        where: { id: ready.id },
      }),
    ).toMatchObject({ status: "READY", payoutId: null });
  });

  it("a payout a daily cap holds is approved and waiting to be sent, and the answer names no cap", async () => {
    await setControls({
      autoApproveLimitPaise: rupees(5_000),
      perPayoutCapPaise: rupees(5_000),
      expertDailyCapPaise: rupees(5_000),
    });
    const cp = await seedExpert();
    await earlierPayout(cp, 5_000, "COMPLETED");
    // ₹4,000 already went to this expert today.
    await prisma.expertPayout.create({
      data: {
        expertProfileId: cp,
        provider: "RAZORPAY",
        amountPaise: BigInt(rupees(4_000)),
        status: "PROCESSING",
        method: "BANK_TRANSFER",
        idempotencyKey: `dbtier_today_${randomUUID()}`,
        tdsDeductedAt: new Date(),
      },
    });
    await earning(cp, 2_000);

    const outcome = await createInstantPayout(cp);

    expect(outcome).toEqual({
      payoutId: expect.any(String),
      amountPaise: rupees(2_000),
      awaitingApproval: false,
      status: "WAITING_TO_SEND",
      sendingPaise: null,
    });
    expect(JSON.stringify(outcome)).not.toMatch(/CAP|capWait|processed/i);
    expect((await payoutOf(outcome.payoutId)).status).toBe("APPROVED");
    expect(createPayout).not.toHaveBeenCalled();
  });
});

describe("a paused expert", () => {
  it("a pause that lands just before the mint's transaction stops the mint", async () => {
    const cp = await seedExpert();
    await earlierPayout(cp, 2_000, "COMPLETED");
    const ready = await earning(cp, 1_000);
    // The batch reads the controls once before it mints; the pause commits at the mint's own read.
    mockBeforeControlsRead = {
      skip: 1,
      run: async () => {
        await prisma.$transaction((tx) =>
          pauseExpertPayouts(tx, cp, new Date()),
        );
      },
    };

    const run = await createPayoutBatch([cp]);

    expect(run.minted).toBe(0);
    expect(
      await prisma.expertPayout.count({
        where: { expertProfileId: cp, batchId: run.batchId },
      }),
    ).toBe(0);
    expect(
      await prisma.expertEarnings.findUniqueOrThrow({
        where: { id: ready.id },
      }),
    ).toMatchObject({ status: "READY", payoutId: null });
  });

  it("a pause that commits between approval's read and its write refuses the approval", async () => {
    const cp = await seedExpert();
    await earning(cp, 1_000);
    const pending = await mint(cp);
    expect(pending.status).toBe("PENDING");
    // The pause commits once approval's first read has returned, before its write.
    const read = prisma.expertPayout.findUnique.bind(prisma.expertPayout);
    const firstRead = vi
      .spyOn(prisma.expertPayout, "findUnique")
      .mockImplementationOnce(((args: Parameters<typeof read>[0]) =>
        read(args).then(async (row) => {
          await prisma.$transaction((tx) =>
            pauseExpertPayouts(tx, cp, new Date()),
          );
          return row;
        })) as unknown as typeof read);

    await expect(approvePayout(pending.id, adminId)).rejects.toBeInstanceOf(
      PayoutExpertPausedError,
    );
    firstRead.mockRestore();
    expect(await payoutOf(pending.id)).toMatchObject({
      status: "PENDING",
      approvedBy: null,
    });
  });

  it("a pause that commits after a mint's snapshot and before it reads the expert: the mint moves no earnings", async () => {
    const cp = await seedExpert();
    await earlierPayout(cp, 2_000, "COMPLETED");
    const ready = await earning(cp, 2_000);
    mockAfterMintControls = async () => {
      await prisma.$transaction((tx) => pauseExpertPayouts(tx, cp, new Date()));
    };

    const run = await createPayoutBatch([cp]);

    expect(run.minted).toBe(0);
    expect(
      await prisma.expertPayout.count({
        where: { expertProfileId: cp, batchId: run.batchId },
      }),
    ).toBe(0);
    expect(
      await prisma.expertEarnings.findUniqueOrThrow({
        where: { id: ready.id },
      }),
    ).toMatchObject({ status: "READY", payoutId: null });
  });

  it("is skipped by the batch, refused Get paid now and approval, held at the send, and paid what accrued after resume", async () => {
    const cp = await seedExpert();
    await earlierPayout(cp, 2_000, "COMPLETED");
    await earning(cp, 1_000);
    const approvedPayout = await mint(cp);
    expect(approvedPayout.status).toBe("APPROVED");
    await setControls({ autoApproveLimitPaise: 0 });
    await earning(cp, 700);
    const pending = await mint(cp);
    expect(pending.status).toBe("PENDING");
    await setControls();

    const open = await prisma.$transaction((tx) =>
      pauseExpertPayouts(tx, cp, new Date()),
    );
    expect(open).toEqual({ pendingPayouts: 1, approvedPayouts: 1 });

    const accrued = await earning(cp, 900, { status: "PENDING" });
    await releaseEarningsFromHold();
    expect(
      await prisma.expertEarnings.findUniqueOrThrow({
        where: { id: accrued.id },
      }),
    ).toMatchObject({ status: "READY", payoutId: null });

    const slice = await createPayoutBatchSlice({ limit: 500 });
    expect(
      await prisma.expertPayout.count({
        where: { expertProfileId: cp, batchId: slice.batchId },
      }),
    ).toBe(0);
    await expect(createInstantPayout(cp)).rejects.toMatchObject({
      code: "PAYOUTS_PAUSED",
      userMessage:
        "Payouts are paused at the moment. Your balance is unchanged. Contact support if you have a question.",
    });
    await expect(createInstantPayout(cp)).rejects.toBeInstanceOf(
      InstantPayoutError,
    );
    await expect(approvePayout(pending.id, adminId)).rejects.toBeInstanceOf(
      PayoutExpertPausedError,
    );
    expect((await payoutOf(pending.id)).status).toBe("PENDING");
    expect(await processPayoutById(approvedPayout.id)).toMatchObject({
      skipped: true,
    });
    expect((await payoutOf(approvedPayout.id)).status).toBe("APPROVED");
    expect(createPayout).not.toHaveBeenCalled();

    await prisma.$transaction((tx) => resumeExpertPayouts(tx, cp));
    expect(await processPayoutById(approvedPayout.id)).toMatchObject({
      success: true,
    });
    const after = await mint(cp);
    expect(after.amountPaise).toBe(rupees(900));
  });
});
