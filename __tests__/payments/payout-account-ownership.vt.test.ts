/**
 * @vitest-environment node
 */

/**
 * The payout account PATCH and DELETE read the caller's expert profile and the
 * account through one body: a caller with no expert profile and an account
 * that is not theirs both answer 404, before any write.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
const mockGetSession = vi.hoisted(() => vi.fn());
const mockFindProfile = vi.hoisted(() => vi.fn());
const mockFindAccount = vi.hoisted(() => vi.fn());
const mockPendingCount = vi.hoisted(() => vi.fn());
vi.mock("@/lib/auth-server", () => ({
  getSession: (...a: unknown[]) => mockGetSession(...a),
}));
vi.mock("@/lib/auth/step-up", () => ({ requireFreshSession: () => null }));
vi.mock("@/lib/prisma", () => ({
  __esModule: true,
  default: {
    expertProfile: { findUnique: (...a: unknown[]) => mockFindProfile(...a) },
    payoutAccount: {
      findUnique: (...a: unknown[]) => mockFindAccount(...a),
      delete: vi.fn(),
    },
    expertPayout: { count: (...a: unknown[]) => mockPendingCount(...a) },
    $transaction: vi.fn(),
  },
}));
vi.mock("@/lib/payments/payouts/payout-account-change", () => ({
  consultantDefaultSwitchStamp: vi.fn(),
  consultantPayoutFreezeUrl: vi.fn(),
  prepareAccountChangedNotice: vi.fn(),
}));
vi.mock("@/lib/payments/payouts/razorpay-payouts", () => ({
  getRazorpayPayoutsService: vi.fn(),
  isRazorpayPayoutsConfigured: () => false,
}));
vi.mock("@sentry/nextjs", () => ({ captureException: vi.fn() }));

import { NextRequest } from "next/server";
import prisma from "@/lib/prisma";
import { DELETE, PATCH } from "@/app/api/consultant/payout-accounts/[id]/route";

const params = { params: Promise.resolve({ id: "pa-1" }) };
const patch = () =>
  PATCH(
    new NextRequest("http://localhost/api/consultant/payout-accounts/pa-1", {
      method: "PATCH",
      body: JSON.stringify({ isDefault: true }),
    }),
    params,
  );
const del = () =>
  DELETE(
    new NextRequest("http://localhost/api/consultant/payout-accounts/pa-1", {
      method: "DELETE",
    }),
    params,
  );

beforeEach(() => {
  vi.clearAllMocks();
  mockGetSession.mockResolvedValue({ user: { id: "u1" } });
  mockFindProfile.mockResolvedValue({ id: "cp-1" });
  mockFindAccount.mockResolvedValue({
    id: "pa-1",
    expertProfileId: "cp-1",
    isDefault: false,
  });
});

describe.each([
  ["PATCH", patch],
  ["DELETE", del],
])("%s a payout account", (_name, call) => {
  it("answers 404 for a caller with no expert profile and reads no account", async () => {
    mockFindProfile.mockResolvedValue(null);

    const res = await call();

    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: "Consultant profile not found" });
    expect(mockFindAccount).not.toHaveBeenCalled();
  });

  it("answers 404 for an account that is missing or belongs to another profile", async () => {
    mockFindAccount.mockResolvedValueOnce(null);
    const missing = await call();
    mockFindAccount.mockResolvedValueOnce({
      id: "pa-1",
      expertProfileId: "cp-other",
    });
    const foreign = await call();

    for (const res of [missing, foreign]) {
      expect(res.status).toBe(404);
      expect(await res.json()).toEqual({ error: "Payout account not found" });
    }
    expect(mockPendingCount).not.toHaveBeenCalled();
    expect(prisma.payoutAccount.delete).not.toHaveBeenCalled();
  });
});
