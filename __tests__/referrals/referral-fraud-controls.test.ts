/**
 * @vitest-environment node
 */

/**
 * Referral fraud controls: alias and disposable refusals at apply, the shared-payer void and the
 * review hold at vest, the admin release and void, and the lost-chargeback void after vest.
 */

import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
const mockPostLedgerTxn = vi.hoisted(() => vi.fn());
vi.mock("@/lib/referrals/referral-notify", () => ({
  stageReferralVoided: vi.fn(async function () {
    return {};
  }),
  stageReferralReward: vi.fn(async function () {
    return {};
  }),
}));
vi.mock("@/lib/novu/stage-then-attempt", () => ({
  flushNotificationsAfter: vi.fn(async () => undefined),
}));
vi.mock("../../lib/payments/ledger/post", () => ({
  postLedgerTxn: (...a: unknown[]) => mockPostLedgerTxn(...a),
}));
vi.mock("../../lib/db/serializable-retry", () => ({
  withSerializableRetry: (fn: () => unknown) => fn(),
}));

const tx = vi.hoisted(() => ({
  referral: {
    findUnique: vi.fn(),
    findFirst: vi.fn(),
    findMany: vi.fn(),
    updateMany: vi.fn(),
    count: vi.fn(),
    create: vi.fn(),
  },
  referralCode: {
    findFirst: vi.fn(),
    findUnique: vi.fn(),
    update: vi.fn(),
    updateMany: vi.fn(),
  },
  referralProgramConfig: { findUnique: vi.fn(), updateMany: vi.fn() },
  referralCredit: {
    findFirst: vi.fn(),
    findMany: vi.fn(),
    findUnique: vi.fn(),
    updateMany: vi.fn(),
  },
  user: { findUnique: vi.fn() },
  payment: { count: vi.fn(), findFirst: vi.fn(), updateMany: vi.fn() },
  expertFeeWaiver: { updateMany: vi.fn() },
  referralCreditUsage: { findMany: vi.fn(), delete: vi.fn() },
}));
vi.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: { $transaction: (fn: (t: unknown) => unknown) => fn(tx) },
}));

import prisma, { type Tx } from "@/lib/prisma";
import {
  isDisposableEmail,
  normaliseEmail,
} from "@/lib/referrals/email-signals";
import {
  applyReferralCode,
  reverseCreditsForPayment,
} from "@/lib/referrals/service";
import { settleQualifyingReferral } from "@/lib/referrals/vesting";
import { releaseHeldReferral, voidHeldReferral } from "@/lib/referrals/review";
import { voidVestedReferralRewards } from "@/lib/referrals/credit-reversal";
import { recordPayerInstruments } from "@/lib/payments/payer-instruments";
import { clampPage } from "@/components/dashboard/backoffice/referrals/HeldReferralsPanel";

const NOW = new Date("2026-11-08T12:00:00Z");
const DAY = 24 * 60 * 60 * 1000;
let T: Tx;
beforeAll(async () => {
  T = await prisma.$transaction(async (t) => t);
});

const config = (over: Record<string, unknown> = {}) => ({
  id: "singleton",
  isActive: true,
  isPaused: false,
  monthlyBudgetPaise: 100_000,
  currentPeriod: "2026-11",
  currentMonthSpentPaise: 0,
  referrerRewardPaise: 30_000,
  discountBps: 0,
  discountMaxPaise: 0,
  redemptionCapBps: 2000,
  minOrderPaise: 50_000,
  creditExpiryDays: 90,
  qualifyWindowDays: 30,
  perCodeLifetimeCap: 25,
  perReferrerYearlyCapPaise: 1_000_000,
  weeklyVestCap: 5,
  expertYearlyReferralCap: 10,
  expertWaiverSessions: 3,
  expertWaiverDays: 90,
  expertReferralBudgetPaise: 180_000,
  holdSameIpReferrals: null,
  holdSameDeviceReferrals: null,
  holdWindowDays: null,
  version: 3,
  updatedAt: NOW,
  ...over,
});

const qualifying = (over: Record<string, unknown> = {}) => ({
  id: "ref-1",
  status: "QUALIFYING",
  referredUserId: "buyer",
  qualifiedAt: new Date(NOW.getTime() - 10 * DAY),
  referralCodeId: "code-1",
  ipHash: "ip-a",
  userAgent: "UA",
  reviewReleasedAt: null,
  referralCode: { userId: "referrer", user: { expertProfile: null } },
  referredUser: { name: "Friend", expertProfile: null },
  qualifyingPayment: {
    id: "pay-1",
    userId: "buyer",
    appointmentId: "appt-1",
    payerVpaHash: "vpa-a",
    payerPhoneHash: null,
    appointment: { appointmentType: "CONSULTATION" },
    refunds: [],
    disputes: [],
    earnings: [{ expertProfile: { userId: "expert" } }],
  },
  qualifyingOccurrence: {
    id: "occ-1",
    completionStatus: "COMPLETED",
    endsAt: new Date(NOW.getTime() - 3 * DAY),
    deletedAt: null,
  },
  ...over,
});

beforeEach(() => {
  vi.clearAllMocks();
  tx.referralProgramConfig.findUnique.mockResolvedValue(config());
  tx.referralProgramConfig.updateMany.mockResolvedValue({ count: 1 });
  tx.referral.updateMany.mockResolvedValue({ count: 1 });
  tx.referral.count.mockResolvedValue(0);
  tx.referralCode.updateMany.mockResolvedValue({ count: 1 });
  tx.referralCredit.findFirst.mockResolvedValue({
    id: "cr-1",
    amountPaise: 30_000,
  });
  tx.referralCredit.updateMany.mockResolvedValue({ count: 1 });
  tx.payment.findFirst.mockResolvedValue(null);
  tx.expertFeeWaiver.updateMany.mockResolvedValue({ count: 0 });
});

describe("apply-time email checks", () => {
  it("normalises aliases and spots disposable domains", () => {
    expect(normaliseEmail("Priya.A+ref@GoogleMail.com")).toBe(
      "priyaa@gmail.com",
    );
    expect(normaliseEmail("p.a+x@example.in")).toBe("p.a@example.in");
    expect(isDisposableEmail("x@mailinator.com")).toBe(true);
    expect(isDisposableEmail("x@inbox.yopmail.com")).toBe(true);
    expect(isDisposableEmail("x@gmail.com")).toBe(false);
  });

  const arrangeApply = (refereeEmail: string, referrerEmail: string) => {
    tx.referralCode.findFirst.mockResolvedValue({
      id: "code-1",
      userId: "referrer",
      totalReferrals: 0,
      maxReferrals: 25,
    });
    tx.user.findUnique.mockImplementation(({ where }) =>
      where.id === "buyer"
        ? { createdAt: new Date(), email: refereeEmail }
        : { name: "Priya", email: referrerEmail },
    );
    tx.payment.count.mockResolvedValue(0);
    tx.referral.findUnique.mockResolvedValue(null);
    tx.referral.create.mockResolvedValue({ id: "ref-new" });
  };

  it.each([
    ["the referrer's own mailbox", "priya.a+2@gmail.com", "priyaa@gmail.com"],
    ["a disposable mailbox", "friend@yopmail.com", "priya@gmail.com"],
  ])("refuses %s like any other refusal", async (_c, referee, referrer) => {
    arrangeApply(referee, referrer);
    expect(await applyReferralCode("buyer", "PRIYA1")).toBeNull();
    expect(tx.referral.create).not.toHaveBeenCalled();
  });

  it("stores the request signals on an accepted referral", async () => {
    arrangeApply("charlotte@example.com", "priya@gmail.com");
    await applyReferralCode("buyer", "PRIYA1", {
      ipHash: "ip-a",
      userAgent: "UA",
    });
    expect(tx.referral.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ ipHash: "ip-a", userAgent: "UA" }),
    });
  });
});

describe("vest-time controls", () => {
  it("voids SHARED_PAYER when the referrer paid with the same UPI address", async () => {
    tx.referral.findUnique.mockResolvedValue(qualifying());
    tx.payment.findFirst.mockResolvedValue({ id: "pay-referrer" });
    expect(await settleQualifyingReferral("ref-1", NOW)).toBe("VOIDED");
    expect(tx.payment.findFirst).toHaveBeenCalledWith({
      where: {
        userId: "referrer",
        id: { not: "pay-1" },
        OR: [{ payerVpaHash: "vpa-a" }],
      },
      select: { id: true },
    });
    expect(tx.referral.updateMany).toHaveBeenCalledWith({
      where: { id: "ref-1", status: "QUALIFYING" },
      data: { status: "VOID", voidReason: "SHARED_PAYER" },
    });
  });

  it("holds a referral whose IP hash recurs, without touching the PENDING credit", async () => {
    tx.referral.findUnique.mockResolvedValue(qualifying());
    tx.referralProgramConfig.findUnique.mockResolvedValue(
      config({ holdSameIpReferrals: 3, holdWindowDays: 7 }),
    );
    tx.referral.count.mockResolvedValue(3);
    expect(await settleQualifyingReferral("ref-1", NOW)).toBe("HELD");
    expect(tx.referral.count).toHaveBeenCalledWith({
      where: {
        referralCodeId: "code-1",
        ipHash: "ip-a",
        signedUpAt: { gte: new Date(NOW.getTime() - 7 * DAY) },
      },
    });
    expect(tx.referral.updateMany).toHaveBeenCalledWith({
      where: { id: "ref-1", status: "QUALIFYING" },
      data: { status: "HELD", heldAt: NOW, heldReason: "SAME_IP" },
    });
    expect(tx.referralCredit.updateMany).not.toHaveBeenCalled();
  });

  it("vests a released referral instead of holding it again", async () => {
    tx.referral.findUnique.mockResolvedValue(
      qualifying({ reviewReleasedAt: NOW }),
    );
    tx.referralProgramConfig.findUnique.mockResolvedValue(
      config({ holdSameIpReferrals: 2 }),
    );
    tx.referral.count.mockResolvedValue(9);
    expect(await settleQualifyingReferral("ref-1", NOW)).toBe("VESTED");
    expect(tx.referral.count).not.toHaveBeenCalled();
  });

  it("release and void move only a HELD row; void takes the PENDING credit with it", async () => {
    expect(await releaseHeldReferral(T, "ref-1", NOW)).toBe("RELEASED");
    expect(tx.referral.updateMany).toHaveBeenLastCalledWith({
      where: { id: "ref-1", status: "HELD" },
      data: { status: "QUALIFYING", reviewReleasedAt: NOW },
    });
    expect(await voidHeldReferral(T, "ref-1", NOW)).toBe("VOIDED");
    expect(tx.referralCredit.updateMany).toHaveBeenCalledWith({
      where: { referralId: "ref-1", state: "PENDING" },
      data: { state: "VOID", voidedAt: NOW },
    });
    tx.referral.updateMany.mockResolvedValue({ count: 0 });
    expect(await voidHeldReferral(T, "ref-1", NOW)).toBe("NOT_HELD");
  });
});

describe("lost chargeback after vest", () => {
  type CreditRow = {
    id: string;
    referralId: string | null;
    sourceCreditId: string | null;
    amountPaise: number;
    usedAmountPaise: number;
    remainingAmountPaise: number;
    state: string;
    vestedAt: Date | null;
    reversedAt: Date | null;
  };
  /** Credit rows whose reads and CAS writes behave like the table. */
  const arrangeCredits = (rows: CreditRow[]) => {
    tx.referral.findMany.mockResolvedValue([
      { id: "ref-1", referralCode: { userId: "referrer" } },
    ]);
    tx.referralCredit.findMany.mockImplementation(async ({ where }) =>
      rows
        .filter((r) =>
          where.sourceCreditId
            ? where.sourceCreditId.in.includes(r.sourceCreditId)
            : where.OR.some(
                (o: { referralId: string }) => o.referralId === r.referralId,
              ),
        )
        .map((r) => ({ id: r.id })),
    );
    tx.referralCredit.findUnique.mockImplementation(async ({ where }) => {
      const row = rows.find((r) => r.id === where.id);
      return row && { ...row };
    });
    tx.referralCredit.updateMany.mockImplementation(async ({ where, data }) => {
      const row = rows.find((r) => r.id === where.id);
      const match =
        !!row &&
        row.reversedAt === where.reversedAt &&
        row.state === where.state &&
        row.remainingAmountPaise === where.remainingAmountPaise;
      if (row && match) Object.assign(row, data);
      return { count: match ? 1 : 0 };
    });
    return rows;
  };
  /** One vested bonus credit. */
  const arrangeCredit = (usedAmountPaise: number) =>
    arrangeCredits([
      {
        id: "cr-1",
        referralId: "ref-1",
        sourceCreditId: null,
        amountPaise: 30_000,
        usedAmountPaise,
        remainingAmountPaise: 30_000 - usedAmountPaise,
        state: "VESTED",
        vestedAt: new Date(NOW.getTime() - 5 * DAY),
        reversedAt: null,
      },
    ])[0];
  const settle = () =>
    voidVestedReferralRewards(T, {
      paymentId: "pay-1",
      disputeId: "disp_1",
      now: NOW,
    });

  it.each([
    ["fully unspent", 0, 30_000],
    ["partly spent", 12_000, 18_000],
  ])(
    "%s: voids the remainder with a balanced reversal",
    async (_c, used, left) => {
      const row = arrangeCredit(used);
      expect(await settle()).toEqual({
        reversedPaise: left,
        waiversRevoked: 0,
      });
      expect(row).toMatchObject({
        state: "VOID",
        amountPaise: used,
        usedAmountPaise: used,
        remainingAmountPaise: 0,
      });
      expect(mockPostLedgerTxn).toHaveBeenCalledTimes(1);
      const [, txn] = mockPostLedgerTxn.mock.calls[0];
      expect(txn.idempotencyKey).toBe("referral-reverse:cr-1");
      expect(txn.postings).toEqual([
        {
          account: { kind: "REFERRAL_CREDIT_LIABILITY" },
          direction: "DEBIT",
          amountPaise: left,
        },
        {
          account: { kind: "PLATFORM_PROMO" },
          direction: "CREDIT",
          amountPaise: left,
        },
      ]);
    },
  );

  it("retires a fully reserved credit, so the failed checkout's restore stays dead", async () => {
    const row = arrangeCredit(30_000);
    expect(await settle()).toEqual({ reversedPaise: 0, waiversRevoked: 0 });
    expect(row).toMatchObject({ state: "VOID", reversedAt: NOW });
    expect(mockPostLedgerTxn).not.toHaveBeenCalled();

    tx.referralCreditUsage.findMany.mockResolvedValue([
      {
        id: "use-1",
        creditId: "cr-1",
        amountPaise: 30_000,
        originalAmountPaise: 30_000,
        restoredAmountPaise: 0,
        credit: { ...row, expiresAt: null },
      },
    ]);
    tx.referralCredit.updateMany.mockImplementation(async ({ where, data }) => {
      const match = row.reversedAt !== null && row.state === where.state;
      if (match) {
        row.usedAmountPaise -= data.usedAmountPaise.decrement;
        row.remainingAmountPaise += data.remainingAmountPaise.increment;
      }
      return { count: match ? 1 : 0 };
    });
    expect(await reverseCreditsForPayment("pay-unpaid", T)).toBe(30_000);
    expect(row).toMatchObject({ state: "VOID", remainingAmountPaise: 30_000 });
    expect(mockPostLedgerTxn).not.toHaveBeenCalled();
  });

  it("reaches a credit restored from the spent, expired bonus", async () => {
    const [root, child] = arrangeCredits([
      {
        id: "cr-1",
        referralId: "ref-1",
        sourceCreditId: null,
        amountPaise: 10_000,
        usedAmountPaise: 10_000,
        remainingAmountPaise: 0,
        state: "EXPIRED",
        vestedAt: new Date(NOW.getTime() - 120 * DAY),
        reversedAt: null,
      },
      {
        id: "cr-2",
        referralId: null,
        sourceCreditId: "cr-1",
        amountPaise: 20_000,
        usedAmountPaise: 0,
        remainingAmountPaise: 20_000,
        state: "VESTED",
        vestedAt: new Date(NOW.getTime() - DAY),
        reversedAt: null,
      },
    ]);
    expect(await settle()).toEqual({
      reversedPaise: 20_000,
      waiversRevoked: 0,
    });
    expect(root).toMatchObject({ state: "EXPIRED", reversedAt: NOW });
    expect(child).toMatchObject({ state: "VOID", remainingAmountPaise: 0 });
    expect(mockPostLedgerTxn).toHaveBeenCalledTimes(1);
    expect(mockPostLedgerTxn.mock.calls[0][1].idempotencyKey).toBe(
      "referral-reverse:cr-2",
    );
  });

  it("a replayed verdict is a no-op", async () => {
    arrangeCredit(0);
    await settle();
    mockPostLedgerTxn.mockClear();
    expect(await settle()).toEqual({ reversedPaise: 0, waiversRevoked: 0 });
    expect(mockPostLedgerTxn).not.toHaveBeenCalled();
  });

  it("leaves a payment that vested no referral untouched", async () => {
    tx.referral.findMany.mockResolvedValue([]);
    expect(await settle()).toEqual({ reversedPaise: 0, waiversRevoked: 0 });
    expect(tx.referralCredit.findMany).not.toHaveBeenCalled();
    expect(tx.expertFeeWaiver.updateMany).not.toHaveBeenCalled();
    expect(mockPostLedgerTxn).not.toHaveBeenCalled();
  });

  it("settles a learner and an expert referral that share the payment", async () => {
    const row = arrangeCredit(0);
    tx.referral.findMany.mockResolvedValue([
      { id: "ref-1", referralCode: { userId: "referrer" } },
      { id: "ref-x", referralCode: { userId: "expert-a" } },
    ]);
    tx.expertFeeWaiver.updateMany.mockResolvedValue({ count: 2 });
    expect(await settle()).toEqual({
      reversedPaise: 30_000,
      waiversRevoked: 2,
    });
    expect(row.state).toBe("VOID");
    expect(tx.expertFeeWaiver.updateMany).toHaveBeenCalledWith({
      where: {
        referralId: { in: ["ref-1", "ref-x"] },
        sessionsRemaining: { gt: 0 },
      },
      data: { sessionsRemaining: 0 },
    });
  });
});

describe("payer instruments at capture", () => {
  it("fills each hash independently and never overwrites a recorded one", async () => {
    process.env.BETTER_AUTH_SECRET = "test-secret-at-least-16";
    const row: Record<string, string | null> = {
      payerVpaHash: null,
      payerPhoneHash: null,
    };
    tx.payment.updateMany.mockImplementation(async ({ where, data }) => {
      const free = Object.keys(data).every((k) => where[k] === null && !row[k]);
      if (free) Object.assign(row, data);
      return { count: free ? 1 : 0 };
    });
    await recordPayerInstruments(T, "pay_1", { contact: "+91 98765 43210" });
    const phone = row.payerPhoneHash;
    expect(phone).toEqual(expect.any(String));
    await recordPayerInstruments(T, "pay_1", {
      contact: "+91 90000 00000",
      upi: { vpa: "friend@okaxis" },
    });
    expect(row.payerVpaHash).toEqual(expect.any(String));
    expect(row.payerPhoneHash).toBe(phone);
  });
});

describe("held queue paging", () => {
  it("steps back when deciding the last row empties the last page", () => {
    expect(clampPage(3, 2)).toBe(2);
    expect(clampPage(2, 0)).toBe(1);
    expect(clampPage(1, 4)).toBe(1);
  });
});
