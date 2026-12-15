/**
 * @jest-environment node
 */

/**
 * A reverse penny drop's validation id is the durable claim on the account it
 * proved: the account is stamped with it on create, and a replayed poll for the
 * same validation returns that account without minting a second fund account.
 */

jest.mock("@sentry/nextjs", () => ({ captureException: jest.fn() }));

const payoutAccount = {
  findUnique: jest.fn(),
  findUniqueOrThrow: jest.fn(),
};
const mockSave = jest.fn();
jest.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: {
    get payoutAccount() {
      return payoutAccount;
    },
    expertProfile: {
      findUniqueOrThrow: jest.fn().mockResolvedValue({
        userId: "u-1",
        user: { name: "Asha Rao", email: "asha@example.com" },
        payoutAccounts: [{ razorpayContactId: "cont_1" }],
      }),
    },
  },
}));
jest.mock("../../lib/redis", () => ({
  acquireLock: jest.fn().mockResolvedValue("token"),
  releaseLock: jest.fn().mockResolvedValue(undefined),
}));
jest.mock("../../lib/payments/payouts/payout-account-change", () => ({
  saveExpertPayoutAccount: (...a: unknown[]) => mockSave(...a),
}));

const createFundAccount = jest.fn();
const fetchFundAccountValidation = jest.fn();
jest.mock("../../lib/payments/payouts/razorpay-payouts", () => ({
  isRazorpayPayoutsConfigured: () => true,
  getRazorpayPayoutsService: () => ({
    fetchFundAccountValidation,
    createFundAccount,
    createContact: jest.fn(),
  }),
  summariseFundAccountValidation: jest.fn(),
}));

import { settleReversePennyDrop } from "../../lib/payments/payouts/reverse-penny-drop";

const VALIDATION = "fav_00000000000001";
/** The row as `PAYOUT_ACCOUNT_READ` selects it for an account the ₹1 proved. */
const ACCOUNT = {
  id: "pa-1",
  provider: "RAZORPAY",
  accountType: "BANK_ACCOUNT",
  accountHolderName: "Asha Rao",
  bankName: "HDFC Bank",
  accountNumberLast4: "4321",
  ifscCode: "HDFC0000001",
  upiId: null,
  isVerified: true,
  nameCheck: "MATCHED",
  isDefault: false,
  createdAt: new Date("2026-12-13T10:00:00Z"),
  bankRegisteredName: "ASHA RAO",
  nameMatchScore: 100,
  fundAccountValidationId: VALIDATION,
  expertProfile: { userId: "u-1" },
  nameEvidenceCase: null,
};
/** The same account as its expert receives it: no bank name, no score, no holder name from the bank. */
const EXPERT_ACCOUNT = {
  id: "pa-1",
  provider: "RAZORPAY",
  accountType: "BANK_ACCOUNT",
  accountHolderName: null,
  bankName: "HDFC Bank",
  accountNumberLast4: "4321",
  ifscCode: "HDFC0000001",
  upiId: null,
  isVerified: true,
  nameCheck: "MATCHED",
  isDefault: false,
  createdAt: new Date("2026-12-13T10:00:00Z"),
  nameReview: null,
};

beforeEach(() => {
  jest.clearAllMocks();
  fetchFundAccountValidation.mockResolvedValue({
    id: VALIDATION,
    status: "completed",
    referenceId: "ep-1",
    accountStatus: "valid",
    registeredName: "Asha Rao",
    nameMatchScore: null,
    failureReason: null,
    bankAccount: {
      accountNumber: "000011114321",
      ifsc: "HDFC0000001",
      bankName: "HDFC Bank",
      accountType: "savings",
    },
    upiIntent: null,
  });
  createFundAccount.mockResolvedValue({ id: "fa_1" });
});

it("a replayed poll returns the account its validation already created", async () => {
  payoutAccount.findUnique.mockResolvedValue(ACCOUNT);

  const outcome = await settleReversePennyDrop("ep-1", VALIDATION);

  expect(outcome).toEqual({ status: "verified", account: EXPERT_ACCOUNT });
  expect(payoutAccount.findUnique).toHaveBeenCalledWith(
    expect.objectContaining({
      where: { fundAccountValidationId: VALIDATION, expertProfileId: "ep-1" },
    }),
  );
  expect(createFundAccount).not.toHaveBeenCalled();
  expect(mockSave).not.toHaveBeenCalled();
});

it("a first settle stamps the validation id on the account it creates", async () => {
  payoutAccount.findUnique.mockResolvedValue(null);
  mockSave.mockResolvedValue(ACCOUNT.id);
  payoutAccount.findUniqueOrThrow.mockResolvedValue(ACCOUNT);

  await settleReversePennyDrop("ep-1", VALIDATION);

  expect(mockSave).toHaveBeenCalledWith(
    expect.objectContaining({
      expertProfileId: "ep-1",
      details: expect.objectContaining({
        fundAccountValidationId: VALIDATION,
        razorpayFundAccId: "fa_1",
      }),
    }),
  );
});
