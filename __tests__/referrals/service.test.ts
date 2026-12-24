/**
 * @vitest-environment node
 */

/**
 * Referral service pins: a refund never restores credit onto an expired credit, and a
 * payment's credits ride one aggregated REFERRAL_CREDIT leg.
 */

import { describe, expect, it, vi } from "vitest";
const WINDOW_DAYS = 30;

const mockTx = vi.hoisted(() => ({
  referral: { findMany: vi.fn() },
  referralCode: { findUnique: vi.fn() },
  referralProgramConfig: { findUnique: vi.fn() },
}));

vi.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: {
    $transaction: (fn: (tx: unknown) => unknown) => fn(mockTx),
    referralCode: {
      findUnique: (...args: unknown[]) =>
        mockTx.referralCode.findUnique(...args),
    },
    referral: {
      findMany: (...args: unknown[]) => mockTx.referral.findMany(...args),
    },
    referralProgramConfig: {
      findUnique: (...args: unknown[]) =>
        mockTx.referralProgramConfig.findUnique(...args),
    },
  },
}));
vi.mock("../../lib/db/serializable-retry", () => ({
  withSerializableRetry: (fn: () => unknown) => fn(),
}));

import {
  applyCreditsToPayment,
  getUserReferrals,
  reverseCreditsForPayment,
} from "@/lib/referrals/service";

const DAY_MS = 24 * 60 * 60 * 1000;

describe("REF-2 — reverseCreditsForPayment skips expired credits", () => {
  it("restores live credits and leaves expired ones untouched", async () => {
    const past = new Date(Date.now() - DAY_MS); // already expired
    const future = new Date(Date.now() + 30 * DAY_MS); // still valid

    const tx = {
      referralCreditUsage: {
        findMany: vi.fn().mockResolvedValue([
          {
            id: "use-expired",
            creditId: "credit-expired",
            amountPaise: 500,
            originalAmountPaise: 500,
            restoredAmountPaise: 0,
            credit: { expiresAt: past },
          },
          {
            id: "use-live",
            creditId: "credit-live",
            amountPaise: 300,
            originalAmountPaise: 300,
            restoredAmountPaise: 0,
            credit: { expiresAt: future },
          },
        ]),
        delete: vi.fn().mockResolvedValue({}),
        update: vi.fn().mockResolvedValue({}),
      },
      referralCredit: {
        updateMany: vi.fn().mockResolvedValue({ count: 1 }),
      },
    };

    // Full refund (no refundAmount) → restore everything still live.
    const restored = await reverseCreditsForPayment("pay-1", tx as never);

    expect(restored).toBe(300); // only the live credit
    expect(tx.referralCredit.updateMany).toHaveBeenCalledTimes(1);
    expect(tx.referralCredit.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ id: "credit-live" }),
      }),
    );
    // The expired credit must never be incremented back to life.
    expect(tx.referralCredit.updateMany).not.toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ id: "credit-expired" }),
      }),
    );
    expect(tx.referralCreditUsage.delete).toHaveBeenCalledWith({
      where: { id: "use-live" },
    });
  });

  it("treats null expiresAt as never-expiring (restores it)", async () => {
    const tx = {
      referralCreditUsage: {
        findMany: vi.fn().mockResolvedValue([
          {
            id: "use-1",
            creditId: "credit-1",
            amountPaise: 200,
            originalAmountPaise: 200,
            restoredAmountPaise: 0,
            credit: { expiresAt: null },
          },
        ]),
        delete: vi.fn().mockResolvedValue({}),
        update: vi.fn().mockResolvedValue({}),
      },
      referralCredit: {
        updateMany: vi.fn().mockResolvedValue({ count: 1 }),
      },
    };

    const restored = await reverseCreditsForPayment("pay-2", tx as never);
    expect(restored).toBe(200);
    expect(tx.referralCredit.updateMany).toHaveBeenCalledTimes(1);
  });
});

describe("applyCreditsToPayment — one REFERRAL_CREDIT leg per payment", () => {
  it("spends two credit rows through two usages and a single aggregated leg", async () => {
    const tx = {
      referralCredit: {
        findMany: vi.fn().mockResolvedValue([
          { id: "c1", remainingAmountPaise: 3000 },
          { id: "c2", remainingAmountPaise: 5000 },
        ]),
        updateMany: vi.fn().mockResolvedValue({ count: 1 }),
      },
      referralCreditUsage: {
        create: vi
          .fn()
          .mockResolvedValueOnce({ id: "use-1" })
          .mockResolvedValueOnce({ id: "use-2" }),
      },
      paymentLeg: { create: vi.fn() },
    };

    const res = await applyCreditsToPayment("u1", 6000, tx as never, "pay-1");

    expect(res).toEqual({ creditsUsed: 6000, remainingToPay: 0 });
    expect(tx.referralCreditUsage.create).toHaveBeenCalledTimes(2);
    expect(tx.paymentLeg.create).toHaveBeenCalledTimes(1);
    expect(tx.paymentLeg.create).toHaveBeenCalledWith({
      data: {
        paymentId: "pay-1",
        source: "REFERRAL_CREDIT",
        amountPaise: 6000,
        sourceRef: "use-1",
      },
    });
  });
});

describe("getUserReferrals — derives EXPIRED status at read time", () => {
  it("projects EXPIRED for stale SIGNED_UP referrals while keeping fresh or VESTED rows intact", async () => {
    mockTx.referralCode.findUnique.mockResolvedValue({ id: "code-1" });
    mockTx.referralProgramConfig.findUnique.mockResolvedValue({
      qualifyWindowDays: WINDOW_DAYS,
    });
    const now = Date.now();
    mockTx.referral.findMany.mockResolvedValue([
      {
        id: "ref-stale-window",
        status: "SIGNED_UP",
        signedUpAt: new Date(now - (WINDOW_DAYS + 2) * DAY_MS),
        referredUser: { name: "Stale SignedUp", image: null },
      },
      {
        id: "ref-fresh",
        status: "SIGNED_UP",
        signedUpAt: new Date(now - 2 * DAY_MS),
        referredUser: { name: "Fresh SignedUp", image: null },
      },
      {
        id: "ref-rewarded",
        status: "VESTED",
        signedUpAt: new Date(now - 60 * DAY_MS),
        referredUser: { name: "Rewarded", image: null },
      },
    ]);

    const result = await getUserReferrals("user-1");

    expect(result.map((r) => ({ id: r.id, status: r.status }))).toEqual([
      { id: "ref-stale-window", status: "EXPIRED" },
      { id: "ref-fresh", status: "SIGNED_UP" },
      { id: "ref-rewarded", status: "VESTED" },
    ]);
  });
});
