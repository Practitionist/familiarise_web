/**
 * @jest-environment node
 */

// A booking that checkout confirms without a gateway never sees a capture, so its commit stages
// the booked notice: a consultation or subscription on its payment, an event seat on its join,
// naming the paying organisation on its rails. A card booking waits for its capture.

const $transaction = jest.fn();
jest.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: { $transaction: (...a: unknown[]) => $transaction(...a) },
}));
jest.mock("../../lib/booking/allocation/host-time-locks", () => ({
  lockHostTimeInTx: jest.fn(async () => {}),
}));
jest.mock("../../lib/booking/expert-standing", () => ({
  assertPlanExpertStandsInTx: jest.fn(async () => {}),
}));
jest.mock("../../lib/payments/operations/cancellation-policy-store", () => ({
  resolveCheckoutCancellationPolicyId: jest.fn(async () => "policy-1"),
}));
jest.mock("../../lib/payments/checkout/self-hold", () => ({
  findSelfHoldAppointmentIds: jest.fn(async () => []),
}));
jest.mock("../../lib/payments/checkout/occupancy-validate", () => ({
  assertConsulteeHasNoOverlappingSession: jest.fn(async () => {}),
  consulteeOverlapError: jest.fn(),
}));
const PLAN = { expertProfileId: "ep-1", organizationId: null };
jest.mock("../../lib/payments/checkout/handlers/consultation", () => ({
  handleConsultationCheckout: jest.fn(async () => ({
    appointment: { id: "appt-1" },
    plan: PLAN,
  })),
}));
jest.mock("../../lib/payments/checkout/handlers/subscription", () => ({
  handleSubscriptionCheckout: jest.fn(async () => ({
    appointment: { id: "appt-1" },
    plan: PLAN,
  })),
}));
jest.mock("../../lib/payments/checkout/handlers/webinar", () => ({
  handleWebinarCheckout: jest.fn(async () => ({
    appointment: { id: "appt-1", occurrences: [] },
    plan: PLAN,
    priorSeat: null,
    heldAt: null,
    amount: 0,
  })),
}));
jest.mock("../../lib/payments/checkout/org-funding", () => ({
  readInvoiceExposurePaise: jest.fn(async () => 0),
  assertWithinInvoiceCreditLimit: jest.fn(),
}));
jest.mock("../../lib/payments/checkout/commit/org-utilization", () => ({
  recordCheckoutUtilization: jest.fn(async () => ({
    capNearBell: null,
    overageBell: null,
  })),
}));
jest.mock("../../lib/payments/checkout/commit/ledger", () => ({
  recordSynchronousEarnings: jest.fn(async () => {}),
}));
jest.mock("../../lib/payments/checkout/commit/payment-legs", () => ({
  settleCheckoutLegs: jest.fn(async () => ({
    actualCreditsApplied: 0,
    creditsRemainingAfter: null,
  })),
}));
jest.mock("../../lib/payments/checkout/commit/payment-row", () => ({
  writeCheckoutPayment: jest.fn(async () => ({
    id: "pay-1",
    rejoined: false,
    reusedPaymentIntent: null,
    expiresAt: null,
  })),
}));
jest.mock("../../lib/referrals/referral-notify", () => ({
  stageCreditsApplied: jest.fn(async () => ({})),
}));
const stageOneToOneNoticeTx = jest.fn();
const stageSeatNoticeTx = jest.fn();
jest.mock("../../lib/payments/checkout/booked-notice", () => ({
  readSeatJoin: jest.fn(async () => ({
    participantId: "part-1",
    joinId: "hist-1",
  })),
  stageOneToOneNoticeTx: (...a: unknown[]) => stageOneToOneNoticeTx(...a),
  stageSeatNoticeTx: (...a: unknown[]) => stageSeatNoticeTx(...a),
}));

import { Prisma } from "@prisma/client";
import { commitCheckout } from "../../lib/payments/checkout/commit";
import type { CheckoutCommitInput } from "../../lib/payments/checkout/commit/types";
import { checkoutDeadline } from "../../lib/payments/checkout/request-deadline";
import { recordCheckoutUtilization } from "../../lib/payments/checkout/commit/org-utilization";

const CONSULTATION_BUNDLE = { bells: [{ id: "bell-c" }] };
const SEAT_BUNDLE = { bells: [{ id: "bell-s" }] };

type Rail = {
  isMockPayment?: boolean;
  isZeroAmountPayment?: boolean;
  isOrgWalletPayment?: boolean;
  isOrgInvoicedPayment?: boolean;
  isOrgLicensedPayment?: boolean;
};
const CARD: Rail = {};
const RAILS: [string, Rail][] = [
  ["WALLET", { isOrgWalletPayment: true }],
  ["INVOICE", { isOrgInvoicedPayment: true }],
  ["LICENSE", { isOrgLicensedPayment: true }],
  ["₹0 by credits", { isZeroAmountPayment: true }],
  ["dev mock", { isMockPayment: true }],
];

/** The organisation named as payer: only its own wallet, invoice or licence pays. */
const payerName = (rail: Rail) =>
  rail.isOrgWalletPayment ||
  rail.isOrgInvoicedPayment ||
  rail.isOrgLicensedPayment
    ? "Acme Corp"
    : null;

function commit(
  appointmentType: "CONSULTATION" | "MENTORSHIP" | "WEBINAR",
  rail: Rail,
) {
  const isOrgSponsoredPayment = payerName(rail) !== null;
  const input: Partial<CheckoutCommitInput> = {
    validatedData: {
      appointmentType,
      planId: "plan-1",
      eventId: appointmentType === "WEBINAR" ? "web-1" : undefined,
    } as CheckoutCommitInput["validatedData"],
    userId: "u-1",
    renewOrAbort: async () => {},
    deadline: checkoutDeadline(),
    hostTimeEntries: [],
    learnerTimes: [],
    perAttemptTtl: 60_000,
    organizationId: isOrgSponsoredPayment ? "org-1" : null,
    fundingSource: null,
    creditEffectiveLimit: null,
    isMockPayment: Boolean(rail.isMockPayment),
    isZeroAmountPayment: Boolean(rail.isZeroAmountPayment),
    isOrgWalletPayment: Boolean(rail.isOrgWalletPayment),
    isOrgInvoicedPayment: Boolean(rail.isOrgInvoicedPayment),
    isOrgLicensedPayment: Boolean(rail.isOrgLicensedPayment),
    isOrgSponsoredPayment,
    priced: {
      amount: 0,
      learnerProfileId: "lp-1",
      buyerName: "Riya",
    } as CheckoutCommitInput["priced"],
    preparedSeatNotice: null,
    paidBy: payerName(rail),
  };
  return commitCheckout(input as CheckoutCommitInput);
}

beforeEach(() => {
  jest.clearAllMocks();
  $transaction.mockImplementation(
    async (fn: (tx: object) => Promise<unknown>) => fn({}),
  );
  stageOneToOneNoticeTx.mockResolvedValue(CONSULTATION_BUNDLE);
  stageSeatNoticeTx.mockResolvedValue(SEAT_BUNDLE);
});

it.each(RAILS)(
  "a %s consultation stages its booked notice on its payment",
  async (_rail, rail) => {
    const result = await commit("CONSULTATION", rail);

    expect(stageOneToOneNoticeTx).toHaveBeenCalledTimes(1);
    expect(stageOneToOneNoticeTx).toHaveBeenCalledWith(expect.anything(), {
      appointmentId: "appt-1",
      appointmentType: "CONSULTATION",
      userId: "u-1",
      buyerName: "Riya",
      paymentId: "pay-1",
      paidBy: payerName(rail),
    });
    expect(stageSeatNoticeTx).not.toHaveBeenCalled();
    expect(result.bookedNotice).toBe(CONSULTATION_BUNDLE);
  },
);

it("a card consultation waits for its capture", async () => {
  const result = await commit("CONSULTATION", CARD);

  expect(stageOneToOneNoticeTx).not.toHaveBeenCalled();
  expect(result.bookedNotice).toBeNull();
});

it.each(RAILS)(
  "a %s webinar seat stages its booked notice on its join",
  async (_rail, rail) => {
    const result = await commit("WEBINAR", rail);

    expect(stageSeatNoticeTx).toHaveBeenCalledTimes(1);
    expect(stageSeatNoticeTx).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        appointmentId: "appt-1",
        appointmentType: "WEBINAR",
        join: { participantId: "part-1", joinId: "hist-1" },
        paidBy: payerName(rail),
      }),
    );
    expect(stageOneToOneNoticeTx).not.toHaveBeenCalled();
    expect(result.bookedNotice).toBe(SEAT_BUNDLE);
  },
);

it.each(RAILS)(
  "a %s subscription tells its expert at checkout, on its payment",
  async (_rail, rail) => {
    const result = await commit("MENTORSHIP", rail);

    expect(stageOneToOneNoticeTx).toHaveBeenCalledTimes(1);
    expect(stageOneToOneNoticeTx).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        appointmentId: "appt-1",
        appointmentType: "MENTORSHIP",
        paymentId: "pay-1",
      }),
    );
    expect(result.bookedNotice).toBe(CONSULTATION_BUNDLE);
  },
);

it("a card subscription waits for its capture", async () => {
  const result = await commit("MENTORSHIP", CARD);

  expect(stageOneToOneNoticeTx).not.toHaveBeenCalled();
  expect(result.bookedNotice).toBeNull();
});

it("a WALLET webinar seat the programme refuses after its seat write stages no booked notice", async () => {
  jest
    .mocked(recordCheckoutUtilization)
    .mockRejectedValueOnce(new Error("programme cap exhausted"));

  await expect(commit("WEBINAR", { isOrgWalletPayment: true })).rejects.toThrow(
    "programme cap exhausted",
  );

  expect(stageSeatNoticeTx).not.toHaveBeenCalled();
});

it("a write conflict's rolled-back notice is replaced by the retry's", async () => {
  const RETRY_BUNDLE = { bells: [{ id: "bell-retry" }] };
  stageOneToOneNoticeTx
    .mockResolvedValueOnce(CONSULTATION_BUNDLE)
    .mockResolvedValueOnce(RETRY_BUNDLE);
  $transaction.mockImplementationOnce(
    async (fn: (tx: object) => Promise<unknown>) => {
      await fn({});
      throw new Prisma.PrismaClientKnownRequestError("serialization failure", {
        code: "P2034",
        clientVersion: "7.10.1",
      });
    },
  );

  const result = await commit("CONSULTATION", { isOrgWalletPayment: true });

  expect($transaction).toHaveBeenCalledTimes(2);
  expect(stageOneToOneNoticeTx).toHaveBeenCalledTimes(2);
  expect(result.bookedNotice).toBe(RETRY_BUNDLE);
});
