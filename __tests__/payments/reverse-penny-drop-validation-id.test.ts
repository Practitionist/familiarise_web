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
  findFirst: jest.fn(),
  create: jest.fn(),
  updateMany: jest.fn(),
};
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
  consultantDefaultSwitchStamp: jest.fn(),
  consultantPayoutFreezeUrl: jest.fn(),
  emailPayoutAccountChanged: jest.fn(),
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
const ACCOUNT = {
  id: "pa-1",
  accountHolderName: "Asha Rao",
  bankName: "HDFC Bank",
  accountNumberLast4: "4321",
  ifscCode: "HDFC0000001",
  isVerified: true,
  isDefault: false,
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
  payoutAccount.findFirst.mockResolvedValue(null);

  const outcome = await settleReversePennyDrop("ep-1", VALIDATION);

  expect(outcome).toEqual({ status: "verified", account: ACCOUNT });
  expect(payoutAccount.findUnique).toHaveBeenCalledWith(
    expect.objectContaining({
      where: { fundAccountValidationId: VALIDATION, expertProfileId: "ep-1" },
    }),
  );
  expect(createFundAccount).not.toHaveBeenCalled();
  expect(payoutAccount.create).not.toHaveBeenCalled();
});

it("a first settle stamps the validation id on the account it creates", async () => {
  payoutAccount.findUnique.mockResolvedValue(null);
  // A verified default already holds the slot, so the plain create path runs.
  payoutAccount.findFirst
    .mockResolvedValueOnce(null)
    .mockResolvedValueOnce({ isVerified: true });
  payoutAccount.create.mockResolvedValue(ACCOUNT);

  await settleReversePennyDrop("ep-1", VALIDATION);

  expect(payoutAccount.create).toHaveBeenCalledWith(
    expect.objectContaining({
      data: expect.objectContaining({
        fundAccountValidationId: VALIDATION,
        razorpayFundAccId: "fa_1",
      }),
    }),
  );
});
