/**
 * @jest-environment node
 */

// A booking that checkout confirms without a gateway never sees a capture, so its commit stages
// the booked notice: a consultation or subscription on its payment, an event seat on its join,
// naming the paying organisation on its rails, unless the learner owes the part over its
// programme's limit. A card booking waits for its capture.

const $transaction = jest.fn();
const mockReadAppointment = jest.fn();
const mockReadLearner = jest.fn(async () => ({ name: "Riya" }));
jest.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: {
    $transaction: (...a: unknown[]) => $transaction(...a),
    webinar: { findUnique: async () => ({ appointment: { id: "appt-1" } }) },
    user: { findUnique: () => mockReadLearner() },
    appointment: { findUnique: () => mockReadAppointment() },
  },
}));
const mockRing = jest.fn(async (..._args: unknown[]) => [
  { success: true, staged: { id: "bell-1" } },
]);
jest.mock("../../lib/novu", () => ({
  notifyAppointmentBooked: (...a: unknown[]) => mockRing(...a),
}));
jest.mock("../../lib/email/preferences", () => ({
  loadEmailRecipients: async (userIds: string[]) =>
    userIds.map((userId) => ({
      userId,
      category: "APPOINTMENTS",
      email: `${userId}@example.com`,
      name: userId,
      zone: "Asia/Kolkata",
      allowed: true,
      unsubscribeUrl: null,
    })),
}));
jest.mock("../../lib/email/render", () => {
  const { renderToStaticMarkup } =
    jest.requireActual<typeof import("react-dom/server")>("react-dom/server");
  return {
    renderEmail: async (element: ReactElement) => {
      const html = renderToStaticMarkup(element);
      return { html, text: html };
    },
  };
});
const mockStagePrepared = jest.fn(
  async (_tx: unknown, _prepared: PreparedRecipientEmails) => [
    { staged: { id: "mail-1" } },
  ],
);
jest.mock("../../lib/email/send-to-recipients", () => ({
  ...jest.requireActual("../../lib/email/send-to-recipients"),
  stagePreparedEmails: (tx: unknown, prepared: PreparedRecipientEmails) =>
    mockStagePrepared(tx, prepared),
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
import { Liquid } from "liquidjs";
import type { ReactElement } from "react";
import type { PreparedRecipientEmails } from "../../lib/email/send-to-recipients";
import { NOVU_WORKFLOW_TEMPLATES } from "../../lib/novu/templates";
import { commitCheckout } from "../../lib/payments/checkout/commit";
import type { CheckoutCommitInput } from "../../lib/payments/checkout/commit/types";
import { checkoutDeadline } from "../../lib/payments/checkout/request-deadline";
import { recordCheckoutUtilization } from "../../lib/payments/checkout/commit/org-utilization";
import { writeCheckoutPayment } from "../../lib/payments/checkout/commit/payment-row";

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
  preparedSeatNotice: CheckoutCommitInput["preparedSeatNotice"] = null,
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
    preparedSeatNotice,
    paidBy: payerName(rail),
  };
  return commitCheckout(input as CheckoutCommitInput);
}

/** The commit's only own write here is the chat mark of the booking it wrote. */
const chatTx = () => ({ chatChannelDirtyMark: { createMany: jest.fn() } });

beforeEach(() => {
  jest.clearAllMocks();
  $transaction.mockImplementation(
    async (fn: (tx: object) => Promise<unknown>) => fn(chatTx()),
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
      await fn(chatTx());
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

describe("an organisation's booking, read as the learner reads it", () => {
  const { prepareSeatNotice, ...real } = jest.requireActual<
    typeof import("../../lib/payments/checkout/booked-notice")
  >("../../lib/payments/checkout/booked-notice");
  const NAMES_THE_PAYER = "Booked by Acme Corp — nothing for you to pay.";
  const WALLET: Rail = { isOrgWalletPayment: true };
  const plan = {
    title: "Career call",
    collaborators: [],
    expertProfile: { user: { id: "host-1", name: "Arjun" } },
  };
  // The row shape APPOINTMENT_FOR_EMAILS_INCLUDE returns.
  const booking = (kind: "CONSULTATION" | "WEBINAR") => ({
    id: "appt-1",
    organizationId: "org-1",
    organization: { name: "Acme Corp" },
    occurrences: [
      {
        startsAt: new Date("2027-11-20T10:00:00Z"),
        endsAt: new Date("2027-11-20T11:00:00Z"),
      },
    ],
    consultation: kind === "CONSULTATION" ? { consultationPlan: plan } : null,
    webinar: kind === "WEBINAR" ? { webinarPlan: plan } : null,
    mentorship: null,
    class: null,
    trial: null,
  });
  const withinLimit = { capNearBell: null, overageBell: null };
  /** What the settled overage returns only when a CHARGE_MEMBER side payment was minted. */
  const overLimit = {
    capNearBell: null,
    overageBell: {
      userId: "u-1",
      programAssignmentId: "assign-1",
      marginalPaise: 50_000,
      overageEventId: "overage-1",
    },
  };
  const meterAnswers = (
    ...answers: (typeof withinLimit | typeof overLimit)[]
  ) =>
    answers.forEach((answer) =>
      jest.mocked(recordCheckoutUtilization).mockResolvedValueOnce(answer),
    );

  const booked = NOVU_WORKFLOW_TEMPLATES.find(
    (t) => t.workflowId === "appointment-booked",
  );
  /** Every bell and email staged for the learner, as text. */
  const learnerReads = () => ({
    bells: mockRing.mock.calls
      .filter(([userIds]) => (userIds as string[]).includes("u-1"))
      .map(([, payload]) =>
        new Liquid().parseAndRenderSync(booked?.inApp?.body ?? "", { payload }),
      ),
    emails: mockStagePrepared.mock.calls.flatMap(([, prepared]) =>
      prepared.messages
        .filter((m) => m.to === "u-1@example.com")
        .map((m) => m.html),
    ),
  });

  /** Checks out as the orchestrator does: a seat's notice is prepared, naming the payer, before the commit. */
  const checkout = async (kind: "CONSULTATION" | "WEBINAR") => {
    mockReadAppointment.mockResolvedValue(booking(kind));
    const prepared =
      kind === "WEBINAR"
        ? await prepareSeatNotice({
            appointmentType: kind,
            eventId: "web-1",
            userId: "u-1",
            paidBy: "Acme Corp",
          })
        : null;
    return commit(kind, WALLET, prepared);
  };

  beforeEach(() => {
    stageOneToOneNoticeTx.mockImplementation(real.stageOneToOneNoticeTx);
    stageSeatNoticeTx.mockImplementation(real.stageSeatNoticeTx);
    $transaction.mockImplementation(
      async (fn: (tx: object) => Promise<unknown>) =>
        fn({
          ...chatTx(),
          appointment: { findUnique: () => mockReadAppointment() },
        }),
    );
  });

  it.each(["CONSULTATION", "WEBINAR"] as const)(
    "a %s over the limit that the learner pays for never says there is nothing to pay",
    async (kind) => {
      meterAnswers(overLimit);
      await checkout(kind);

      const { bells, emails } = learnerReads();
      expect(bells).toEqual([expect.stringContaining("Career call is booked")]);
      expect(emails).toEqual([expect.stringContaining("Career call")]);
      for (const text of [...bells, ...emails]) {
        expect(text).not.toContain("Booked by");
        expect(text).not.toMatch(/\bpa(y|id)\b/i);
      }
    },
  );

  it.each(["CONSULTATION", "WEBINAR"] as const)(
    "a %s with no extra amount for the learner names the organisation that paid",
    async (kind) => {
      meterAnswers(withinLimit);
      await checkout(kind);

      const { bells, emails } = learnerReads();
      expect(bells).toEqual([expect.stringContaining(NAMES_THE_PAYER)]);
      expect(emails).toEqual([expect.stringContaining(NAMES_THE_PAYER)]);
    },
  );

  it("a retry the programme's limit caught answers with its own notice, not the first attempt's", async () => {
    meterAnswers(withinLimit, overLimit);
    const attempt = $transaction.getMockImplementation();
    $transaction.mockImplementationOnce(async (fn) => {
      await attempt?.(fn);
      throw new Prisma.PrismaClientKnownRequestError("serialization failure", {
        code: "P2034",
        clientVersion: "7.10.1",
      });
    });
    await checkout("WEBINAR");

    const { bells, emails } = learnerReads();
    expect(bells).toHaveLength(2);
    expect(bells[1]).not.toContain("Booked by");
    expect(emails[1]).not.toContain("Booked by");
  });

  it("a replayed checkout stages no second notice", async () => {
    meterAnswers(overLimit);
    await checkout("CONSULTATION");
    const first = learnerReads();

    // The replay carries the first attempt's idempotency key, which its payment write refuses.
    jest.mocked(writeCheckoutPayment).mockRejectedValueOnce(
      new Prisma.PrismaClientKnownRequestError("duplicate key", {
        code: "P2002",
        clientVersion: "7.10.1",
      }),
    );
    await expect(checkout("CONSULTATION")).rejects.toThrow("duplicate key");
    expect(learnerReads()).toEqual(first);
  });
});
