/**
 * @jest-environment node
 */

/**
 * A payee's first payout account asks to be the default from a read of "no
 * accounts yet". When a concurrent first add wins the default slot
 * (payout_account_one_default), the loser is still saved, as a non-default
 * with no change email, and a failure that is not that unique propagates.
 */

const mockGetSession = jest.fn();
const mockFindProfile = jest.fn();
const mockCreate = jest.fn();
const mockStamp = jest.fn();
const mockEmail = jest.fn();
jest.mock("@/lib/auth-server", () => ({
  getSession: (...a: unknown[]) => mockGetSession(...a),
}));
jest.mock("@/lib/auth/step-up", () => ({ requireFreshSession: () => null }));
jest.mock("@/lib/prisma", () => ({
  __esModule: true,
  default: {
    expertProfile: { findUnique: (...a: unknown[]) => mockFindProfile(...a) },
    payoutAccount: { create: (...a: unknown[]) => mockCreate(...a) },
  },
}));
jest.mock("@/lib/payments/payouts/payout-account-change", () => ({
  consultantDefaultSwitchStamp: (...a: unknown[]) => mockStamp(...a),
  consultantPayoutFreezeUrl: () => "https://example.test/freeze",
  emailPayoutAccountChanged: (...a: unknown[]) => mockEmail(...a),
}));
jest.mock("@/lib/payments/payouts", () => ({
  isRazorpayPayoutsConfigured: () => true,
  getRazorpayPayoutsService: () => ({
    createContact: async () => ({ id: "cont_1" }),
    createFundAccount: async () => ({ id: "fa_1" }),
    validateBankAccount: async () => ({ accountStatus: "created" }),
  }),
}));
jest.mock("@sentry/nextjs", () => ({ captureException: jest.fn() }));

import { NextRequest } from "next/server";
import { POST } from "@/app/api/consultant/payout-accounts/route";

const post = () =>
  POST(
    new NextRequest("http://localhost/api/consultant/payout-accounts", {
      method: "POST",
      body: JSON.stringify({
        accountType: "UPI",
        accountHolderName: "Asha Rao",
        upiId: "asha@okbank",
      }),
    }),
  );

const uniqueViolation = () =>
  Object.assign(new Error("Unique constraint failed"), { code: "P2002" });

beforeEach(() => {
  jest.clearAllMocks();
  mockGetSession.mockResolvedValue({ user: { id: "u1" } });
  mockFindProfile.mockResolvedValue({
    id: "cp-1",
    user: { name: "Asha", email: "asha@example.test" },
    payoutAccounts: [],
  });
  mockStamp.mockResolvedValue({ payoutsAllowedFromAt: new Date("2027-01-01") });
  mockCreate.mockImplementation(async ({ data }) => ({ id: "pa-1", ...data }));
});

describe("POST /api/consultant/payout-accounts, first account", () => {
  it("creates the first account as the default and emails the change", async () => {
    const res = await post();
    expect(res.status).toBe(200);
    expect(mockCreate).toHaveBeenCalledTimes(1);
    expect(mockCreate.mock.calls[0][0].data).toMatchObject({
      isDefault: true,
    });
    expect(mockEmail).toHaveBeenCalledTimes(1);
  });

  it("saves the loser of a default race as a non-default, with no change email", async () => {
    mockCreate.mockRejectedValueOnce(uniqueViolation());
    const res = await post();
    expect(res.status).toBe(200);
    expect(mockCreate).toHaveBeenCalledTimes(2);
    const retry = mockCreate.mock.calls[1][0].data;
    expect(retry).toMatchObject({
      isDefault: false,
      razorpayFundAccId: "fa_1",
    });
    expect(retry).not.toHaveProperty("payoutsAllowedFromAt");
    expect(mockEmail).not.toHaveBeenCalled();
  });

  it("does not retry a failure that is not a unique violation", async () => {
    mockCreate.mockRejectedValueOnce(new Error("connection reset"));
    const res = await post();
    expect(res.status).toBe(500);
    expect(mockCreate).toHaveBeenCalledTimes(1);
  });

  it("does not retry a unique violation on a later account", async () => {
    mockFindProfile.mockResolvedValue({
      id: "cp-1",
      user: { name: "Asha", email: "asha@example.test" },
      payoutAccounts: [{ razorpayContactId: "cont_0" }],
    });
    mockCreate.mockRejectedValueOnce(uniqueViolation());
    const res = await post();
    expect(res.status).toBe(500);
    expect(mockCreate).toHaveBeenCalledTimes(1);
  });
});
