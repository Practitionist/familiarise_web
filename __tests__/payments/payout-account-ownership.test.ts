/**
 * @jest-environment node
 */

/**
 * The payout account PATCH and DELETE read the caller's expert profile and the
 * account through one body: a caller with no expert profile and an account
 * that is not theirs both answer 404, before any write.
 */

const mockGetSession = jest.fn();
const mockFindProfile = jest.fn();
const mockFindAccount = jest.fn();
const mockPendingCount = jest.fn();
jest.mock("@/lib/auth-server", () => ({
  getSession: (...a: unknown[]) => mockGetSession(...a),
}));
jest.mock("@/lib/auth/step-up", () => ({ requireFreshSession: () => null }));
jest.mock("@/lib/prisma", () => ({
  __esModule: true,
  default: {
    expertProfile: { findUnique: (...a: unknown[]) => mockFindProfile(...a) },
    payoutAccount: {
      findUnique: (...a: unknown[]) => mockFindAccount(...a),
      delete: jest.fn(),
    },
    expertPayout: { count: (...a: unknown[]) => mockPendingCount(...a) },
    $transaction: jest.fn(),
  },
}));
jest.mock("@/lib/payments/payouts/payout-account-change", () => ({
  consultantDefaultSwitchStamp: jest.fn(),
  consultantPayoutFreezeUrl: jest.fn(),
  emailPayoutAccountChanged: jest.fn(),
}));
jest.mock("@/lib/payments/payouts/razorpay-payouts", () => ({
  getRazorpayPayoutsService: jest.fn(),
  isRazorpayPayoutsConfigured: () => false,
}));
jest.mock("@sentry/nextjs", () => ({ captureException: jest.fn() }));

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
  jest.clearAllMocks();
  mockGetSession.mockResolvedValue({ user: { id: "u1" } });
  mockFindProfile.mockResolvedValue({ id: "cp-1" });
  mockFindAccount.mockResolvedValue({
    id: "pa-1",
    consultantProfileId: "cp-1",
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
      consultantProfileId: "cp-other",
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
