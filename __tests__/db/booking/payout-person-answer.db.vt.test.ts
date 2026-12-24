/**
 * A refund left to a person stops a payout that was claimed earlier and not
 * sent, on both rails and real Postgres: its earnings are batched and take no
 * hold, so the send gate reads the open items itself. An item that commits while
 * the send is deciding stops it too, and once it is answered the same payout goes.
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
import prisma, { type Tx } from "../../../lib/prisma";
import { HOUR_MS, seedConsultee, seedHost, seedOneToOne } from "./harness";
import { openPayoutControlsForSuite } from "./harness-payout-controls";
import { spendReferralCredit } from "./harness-seat-leave";

/** Runs once, right after the `left`-th send-gate read from now returns: the pause before the write that read authorises. */
let mockAfterGate: { left: number; run: () => Promise<void> } | null =
  vi.hoisted(() => null);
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

import { queuePartialCreditReturn } from "../../../lib/booking/plan-late-no-show-refund";
import { closeUnrecordedShareNothingOwed } from "../../../lib/backoffice/unrecorded-share";
import { recordPartialCreditTx } from "../../../lib/payments/operations/partial-credit";
import {
  stampOwedOrHeld,
  stampRefundOwed,
} from "../../../lib/payments/operations/refund-owed";
import { TOP_UP_SETTLED_PREFIX } from "../../../lib/payments/operations/top-up-attribution";
import { PARTIAL_CREDIT_CLOSED_PREFIX } from "../../../lib/payments/operations/refund-purpose";
import {
  recordSeatShareRowsTx,
  seatShareRowKey,
} from "../../../lib/payments/operations/seat-share-row";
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
const PRICE = 1_000_000;
const SHARE = 900_000;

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
  mockAfterGate = null;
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

type Batched = { payoutId: string; paymentId: string; userId: string };

async function seedPayment(userId: string) {
  return prisma.payment.create({
    data: {
      amountPaise: BigInt(PRICE),
      originalAmountPaise: BigInt(PRICE),
      paymentMethod: "CARD",
      paymentIntent: `order_dbtier_${randomUUID()}`,
      paymentGateway: "RAZORPAY",
      paymentStatus: "SUCCEEDED",
      userId,
      isMockPayment: true,
      legs: { create: [{ source: "CARD", amountPaise: BigInt(PRICE) }] },
      expiresAt: null,
    },
    select: { id: true },
  });
}

/** An approved expert payout of one ₹9,000 earning, handed back once by an earlier run that sent nothing. */
async function expertPayout(): Promise<Batched> {
  const host = await seedHost();
  const { userId } = await seedConsultee();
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
  });
  const payment = await seedPayment(userId);
  await prisma.expertEarnings.create({
    data: {
      expertProfileId: host.expertProfileId,
      paymentId: payment.id,
      grossAmountPaise: BigInt(PRICE),
      platformFeePaise: BigInt(PRICE - SHARE),
      expertSharePaise: BigInt(SHARE),
      status: "READY",
      holdUntilAt: new Date(Date.now() - 60_000),
    },
  });
  await createPayoutBatch([host.expertProfileId]);
  const { id } = await prisma.expertPayout.findFirstOrThrow({
    where: { expertProfileId: host.expertProfileId },
    select: { id: true },
  });
  await prisma.expertPayout.update({
    where: { id },
    data: { status: "APPROVED", approvedBy: "admin_dbtier", retryCount: 1 },
  });
  return { payoutId: id, paymentId: payment.id, userId };
}

/** The same on the organisation rail. */
async function orgPayout(): Promise<Batched> {
  const { userId } = await seedConsultee();
  const org = await prisma.organization.create({
    data: { name: "Host org", slug: `db-tier-${randomUUID()}` },
    select: { id: true },
  });
  const settledAt = new Date(Date.now() - 3 * DAY_MS);
  const account = await prisma.organizationPayoutAccount.create({
    data: {
      organizationId: org.id,
      accountHolderName: "Host org",
      accountNumberLast4: "4321",
      bankName: "Test Bank",
      ifscCode: "TEST0000001",
      razorpayFundAccountId: `fa_dbtier_${randomUUID()}`,
      status: "VERIFIED",
      verifiedAt: settledAt,
    },
    select: { id: true },
  });
  await prisma.$executeRaw`UPDATE "OrganizationPayoutAccount" SET "updatedAt" = ${settledAt} WHERE id = ${account.id}`;
  const payment = await seedPayment(userId);
  await prisma.organizationEarnings.create({
    data: {
      organizationId: org.id,
      paymentId: payment.id,
      grossAmountPaise: BigInt(PRICE),
      platformFeePaise: BigInt(PRICE - SHARE),
      orgSharePaise: BigInt(SHARE),
      expertSharePaise: BigInt(0),
      status: "READY",
      holdUntilAt: null,
    },
  });
  const { payoutId } = await createOrgPayoutBatch(
    org.id,
    new Date(Date.now() - DAY_MS),
    new Date(Date.now() + 60_000),
  );
  await prisma.organizationPayout.update({
    where: { id: payoutId },
    data: {
      status: "APPROVED",
      approvedBy: "admin_dbtier",
      orgApprovedBy: "owner_dbtier",
      retryCount: 1,
    },
  });
  return { payoutId, paymentId: payment.id, userId };
}

/** One kind of refund left to a person: how a door writes it, and how a person answers that nothing is owed. */
type Item = {
  before: (s: Batched) => Promise<unknown>;
  write: (tx: Tx, s: Batched) => Promise<unknown>;
  answer: (s: Batched) => Promise<unknown>;
};

const seatShare: Item = {
  before: async () => undefined,
  write: (tx, { paymentId }) =>
    recordSeatShareRowsTx(tx, [
      {
        row: {
          paymentId,
          appointmentId: null,
          cause: "database tier",
          undeliveredPaise: 100_000,
          bankFigurePaise: 0,
          balancePaise: PRICE,
          returnedPaise: 0,
          deliveredOccurrenceIds: [],
        },
        refunds: [],
      },
    ]),
  answer: async ({ paymentId, userId }) => {
    const row = await prisma.systemEvent.findFirstOrThrow({
      where: { correlationId: seatShareRowKey(paymentId) },
      select: { id: true },
    });
    await prisma.$transaction((tx) =>
      closeUnrecordedShareNothingOwed(tx, {
        rowId: row.id,
        paymentId,
        initiatedByUserId: userId,
        reason: "nothing owed",
      }),
    );
  },
};

const creditReturn: Item = {
  before: ({ userId, paymentId }) =>
    spendReferralCredit(userId, paymentId, 100_000),
  write: (tx, { paymentId }) =>
    recordPartialCreditTx(tx, { paymentId, cause: "database tier" }),
  answer: ({ paymentId }) =>
    prisma.systemEvent.create({
      data: {
        category: "BOOKING",
        severity: "INFO",
        message: "no credit owed",
        correlationId: `${PARTIAL_CREDIT_CLOSED_PREFIX}${paymentId}`,
      },
    }),
};

/** A top-up held behind an older refund that has since been sent. */
const heldTopUp: Item = {
  before: async () => undefined,
  write: async (tx, { paymentId }) => {
    const older = { paymentId, amountPaise: 50_000, reason: "database tier" };
    await stampRefundOwed(tx, { ...older, key: `cancel:${paymentId}` });
    await stampOwedOrHeld(tx, { ...older, key: `plan-end:${paymentId}` });
    await tx.payment.update({
      where: { id: paymentId },
      data: { refundOwedKey: null, refundOwedPaise: null },
    });
  },
  answer: ({ paymentId }) =>
    prisma.systemEvent.create({
      data: {
        category: "PAYMENT",
        severity: "INFO",
        message: "settled",
        correlationId: `${TOP_UP_SETTLED_PREFIX}owed-already-held:${paymentId}:plan-end:${paymentId}`,
        context: { settledPaise: 50_000, leftPaise: 0 },
      },
    }),
};

const agePayout = {
  expert: (id: string, at: Date) =>
    prisma.$executeRaw`UPDATE "ExpertPayout" SET "updatedAt" = ${at} WHERE id = ${id}`,
  organisation: (id: string, at: Date) =>
    prisma.$executeRaw`UPDATE "OrganizationPayout" SET "updatedAt" = ${at} WHERE id = ${id}`,
};

describe.each([
  { rail: "expert" as const, seed: expertPayout, send: processPayoutById },
  { rail: "organisation" as const, seed: orgPayout, send: processOrgPayout },
])("the $rail rail", ({ rail, seed, send }) => {
  async function batched(item: Item) {
    const s = await seed();
    mine.add(s.payoutId);
    await item.before(s);
    return s;
  }
  /** The next run: the approval pass, then the stuck-payout job for one a run left claimed. */
  async function nextRun(payoutId: string) {
    await send(payoutId);
    await agePayout[rail](payoutId, new Date(Date.now() - 2 * DAY_MS));
    await handleStuckPayouts({ limit: 500 });
  }

  it.each([
    ["a seat's share", seatShare],
    ["a credit return", creditReturn],
    ["a held top-up", heldTopUp],
  ])(
    "%s left to a person holds the payout, and once answered the same payout goes, once",
    async (_, item) => {
      const s = await batched(item);
      await prisma.$transaction((tx) => item.write(tx, s));

      await nextRun(s.payoutId);
      expect(createPayout).not.toHaveBeenCalled();

      await item.answer(s);
      await nextRun(s.payoutId);
      expect(createPayout).toHaveBeenCalledTimes(1);
      expect(createPayout.mock.calls[0][0]).toMatchObject({
        referenceId: s.payoutId,
      });
    },
  );

  it("an item that commits between the send's gate read and its write stops the send; once answered, the payout goes, once", async () => {
    const s = await batched(seatShare);
    // The second gate read is the send's, after the claim's.
    mockAfterGate = {
      left: 2,
      run: async () => {
        await prisma.$transaction((tx) => seatShare.write(tx, s));
      },
    };

    await send(s.payoutId);
    expect(mockAfterGate).toBeNull();
    expect(createPayout).not.toHaveBeenCalled();

    await seatShare.answer(s);
    await nextRun(s.payoutId);
    expect(createPayout).toHaveBeenCalledTimes(1);
  });
});

it("a plan's queued credit return holds nothing: its delivered earnings are paid", async () => {
  const s = await expertPayout();
  mine.add(s.payoutId);
  await creditReturn.before(s);
  const startsAt = new Date(Date.now() + DAY_MS);
  const plan = await seedOneToOne(
    "subscription",
    await seedHost(),
    await seedConsultee(),
    { startsAt, endsAt: new Date(startsAt.getTime() + HOUR_MS) },
    { status: "APPROVED", isTentative: false },
  );
  await prisma.payment.update({
    where: { id: s.paymentId },
    data: { appointmentId: plan.appointmentId },
  });
  await prisma.$transaction((tx) =>
    queuePartialCreditReturn(tx, {
      paymentId: s.paymentId,
      appointmentId: plan.appointmentId,
      occurrenceId: randomUUID(),
      sessionsTotal: 4,
    }),
  );

  await processPayoutById(s.payoutId);
  expect(createPayout).toHaveBeenCalledTimes(1);
});
