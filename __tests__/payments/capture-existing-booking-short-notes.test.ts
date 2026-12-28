/**
 * @vitest-environment node
 */

/**
 * A capture on a booking that already exists is confirmed from our rows: its
 * type and its trial come from the appointment, whatever the gateway notes
 * carry. The notes here are built by the real mint builders from what the
 * client really sends, or are empty, or name another booking.
 */

import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
  type Mock,
} from "vitest";
import "../fixtures/held-times-free";
const withSerializableRetry = vi.hoisted(() =>
  vi.fn(async (fn: () => unknown) => fn()),
);
vi.mock("../../lib/db/serializable-retry", () => ({
  __esModule: true,
  withSerializableRetry: (fn: () => unknown) => withSerializableRetry(fn),
}));
vi.mock("@sentry/nextjs", () => ({
  __esModule: true,
  captureException: vi.fn(),
  captureMessage: vi.fn(),
}));

const tx = vi.hoisted(() => ({
  $executeRaw: vi.fn(async () => 0),
  $queryRaw: vi.fn(async () => [{ prior: "0" }]),
  payment: {
    findUnique: vi.fn(),
    update: vi.fn(async function () {
      return {};
    }),
    updateMany: vi.fn(async function () {
      return { count: 1 };
    }),
    count: vi.fn(async () => 1),
  },
  appointment: { findUnique: vi.fn(), updateMany: vi.fn() },
  systemEvent: { findFirst: vi.fn(async () => null) },
  appointmentOccurrence: {
    findMany: vi.fn(async (): Promise<unknown[]> => []),
    findFirst: vi.fn(async (): Promise<unknown> => null),
    updateMany: vi.fn(async function () {
      return { count: 1 };
    }),
    count: vi.fn(async () => 0),
  },
  chatChannelDirtyMark: { createMany: vi.fn() },
  appointmentParticipant: {
    findMany: vi.fn(async () => []),
    updateMany: vi.fn(async function () {
      return { count: 2 };
    }),
  },
  expertProfile: { findUnique: vi.fn(async () => null) },
  consultation: { findUnique: vi.fn() },
  mentorship: { findUnique: vi.fn() },
  trial: { findUnique: vi.fn() },
}));

const runTransaction = vi.hoisted(() =>
  vi.fn(async (fn: (t: unknown) => unknown) => fn(tx)),
);
/** The pre-transaction lookups read the same Payment row the transaction does. */
const globalPaymentFindUnique = vi.hoisted(() => vi.fn());
vi.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: {
    $transaction: (fn: (t: unknown) => unknown) => runTransaction(fn),
    payment: {
      findUnique: (...a: unknown[]) => globalPaymentFindUnique(...a),
      update: vi.fn(async function () {
        return {};
      }),
      updateMany: vi.fn(async function () {
        return { count: 1 };
      }),
    },
    appointment: { findUnique: vi.fn(async () => null) },
    appointmentOccurrence: { findFirst: vi.fn(async () => null) },
  },
}));

// The gateway is never reached from a unit suite: a pin that wanders into an order read fails loudly.
const fetchRazorpayOrder = vi.hoisted(() =>
  vi.fn(async () => {
    throw new Error("unit suite reached the gateway");
  }),
);
vi.mock("../../lib/payments/core/razorpay", async () => ({
  __esModule: true,
  sanitizeRazorpayNotes: (
    await vi.importActual<typeof import("../../lib/payments/core/razorpay")>(
      "../../lib/payments/core/razorpay",
    )
  ).sanitizeRazorpayNotes,
  fetchRazorpayOrder: (...a: unknown[]) => fetchRazorpayOrder(...(a as [])),
}));

const createEarningsFromPayment = vi.hoisted(() =>
  vi.fn(async (..._a: unknown[]) => undefined),
);
const planEarningsForPayment = vi.hoisted(() =>
  vi.fn(async (..._a: unknown[]): Promise<unknown> => null),
);
const resolvePaymentForEarnings = vi.hoisted(() =>
  vi.fn(async function (..._a: unknown[]) {
    return {
      paymentForEarnings: { id: "pay1" },
      earningsAppointmentType: "MENTORSHIP",
      expertProfileId: "expert-profile-1",
    };
  }),
);
vi.mock("../../lib/payments/payouts", () => ({
  __esModule: true,
  createEarningsFromPayment: (...a: unknown[]) =>
    createEarningsFromPayment(...a),
  planEarningsForPayment: (...a: unknown[]) => planEarningsForPayment(...a),
  resolvePaymentForEarnings: (...a: unknown[]) =>
    resolvePaymentForEarnings(...a),
  reverseEarningsForPayment: vi.fn(),
}));
const postUnappliedReceipt = vi.hoisted(() => vi.fn(async () => undefined));
vi.mock("../../lib/payments/ledger/unapplied-receipts", () => ({
  __esModule: true,
  postUnappliedReceipt: (...a: unknown[]) => postUnappliedReceipt(...(a as [])),
  releaseUnappliedReceipt: vi.fn(async () => undefined),
}));
const transitionTrial = vi.hoisted(() => vi.fn(async () => undefined));
const transitionOccurrenceCompletion = vi.hoisted(() => vi.fn());
vi.mock("../../lib/booking/transitions", () => ({
  __esModule: true,
  REQUEST_ALLOWED_FROM: {},
  transitionClassEvent: vi.fn(),
  transitionConsultationRequest: vi.fn(async () => undefined),
  transitionOccurrenceCompletion: (...a: unknown[]) =>
    transitionOccurrenceCompletion(...a),
  transitionMentorshipRequest: vi.fn(),
  transitionTrial: (...a: unknown[]) => transitionTrial(...(a as [])),
  transitionWebinarEvent: vi.fn(),
}));
const transitionParticipant = vi.hoisted(() => vi.fn(async () => 1));
vi.mock("../../lib/booking/participants", async () => ({
  ...(await vi.importActual<typeof import("../../lib/booking/participants")>(
    "../../lib/booking/participants",
  )),
  transitionParticipant: (...a: unknown[]) =>
    transitionParticipant(...(a as [])),
}));
vi.mock("../../lib/booking/backup-interest", () => ({
  __esModule: true,
  markAppointmentWindowsBooked: vi.fn(async () => undefined),
}));
vi.mock("../../lib/trials/conversion", () => ({
  __esModule: true,
  convertCompletedTrial: vi.fn(async () => undefined),
}));
// The real savepoint runs only where a pin asks for it.
const referralSavepoint = vi.hoisted(() => ({ real: false }));
vi.mock("../../lib/referrals/capture", () => ({
  __esModule: true,
  recordReferralCaptureInSavepoint: async (
    ...a: Parameters<
      typeof import("../../lib/referrals/capture").recordReferralCaptureInSavepoint
    >
  ) =>
    referralSavepoint.real
      ? (
          await vi.importActual<typeof import("../../lib/referrals/capture")>(
            "../../lib/referrals/capture",
          )
        ).recordReferralCaptureInSavepoint(...a)
      : Promise.resolve(undefined),
}));
vi.mock("../../lib/referrals/referral-notify", () => ({
  __esModule: true,
  readCreditsApplied: vi.fn(async () => null),
  prepareCreditsAppliedEmail: vi.fn(async () => null),
  stageCreditsApplied: vi.fn(async function () {
    return {};
  }),
}));
vi.mock("../../lib/referrals/service", () => ({ __esModule: true }));
vi.mock("../../lib/payments/webhooks/staged-emails", () => ({
  __esModule: true,
  loadAppointmentForEmails: vi.fn(async () => null),
  prepareBookedEmails: vi.fn(),
  preparePaymentFailedEmail: vi.fn(),
  preparePaymentSuccessEmail: vi.fn(),
  resolveAppointmentNotificationContext: vi.fn(async () => null),
  stageBookedEmails: vi.fn(),
  stagePaymentFailedEmail: vi.fn(),
  stagePaymentSuccessBells: vi.fn(),
  stagePaymentSuccessEmail: vi.fn(),
}));
const createAppointmentFromWebhook = vi.hoisted(() => vi.fn());
vi.mock("../../lib/payments/webhooks/legacy-appointment-creation", () => ({
  __esModule: true,
  createAppointmentFromWebhook: (...a: unknown[]) =>
    createAppointmentFromWebhook(...a),
  LegacyHostTimeHeldError: class extends Error {},
  RecoveryAlreadyDoneError: class extends Error {},
  RecoveryRefusedError: class extends Error {},
}));
vi.mock("../../lib/payments/billing/consumer-invoice", () => ({
  __esModule: true,
  mintConsumerInvoiceBestEffort: vi.fn(async () => undefined),
}));
vi.mock("../../lib/payments/operations/refund", () => ({
  __esModule: true,
  refundPayment: vi.fn(),
}));
vi.mock("../../lib/email", () => ({
  __esModule: true,
  attempt: vi.fn(),
  attemptStaged: vi.fn(),
  EMAIL_BUDGET_MS: { WEBHOOK: 1 },
}));
vi.mock("../../lib/novu", () => ({
  __esModule: true,
  attemptTrigger: vi.fn(),
  notifyPaymentSuccess: vi.fn(),
  notifyPaymentFailed: vi.fn(),
  notifyAppointmentBooked: vi.fn(),
  notifyTrialCancelled: vi.fn(),
}));
vi.mock("../../lib/stream-logger", () => ({
  __esModule: true,
  streamLogger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
const flushNotificationsAfter = vi.hoisted(() =>
  vi.fn(async (..._a: unknown[]) => undefined),
);
vi.mock("../../lib/novu/stage-then-attempt", () => ({
  __esModule: true,
  flushNotificationsAfter: (...a: unknown[]) => flushNotificationsAfter(...a),
}));
vi.mock("../../lib/email/senders/booking", () => ({
  __esModule: true,
  stageTrialLifecycleEmail: vi.fn(async () => []),
}));
const recordSystemErrorSafe = vi.hoisted(() =>
  vi.fn(async (..._a: unknown[]) => undefined),
);
vi.mock("../../lib/enterprise/system-events", () => ({
  __esModule: true,
  recordSystemError: () => Promise.resolve(),
  recordSystemErrorSafe: (...a: unknown[]) => recordSystemErrorSafe(...a),
}));

import { AppointmentsType, TrialStatus } from "@prisma/client";

import { handlePaymentSuccess } from "../../lib/payments/webhooks/handlers";
import { refundPayment } from "../../lib/payments/operations/refund";
import { mintConsumerInvoiceBestEffort } from "../../lib/payments/billing/consumer-invoice";
import { loadAppointmentForEmails } from "../../lib/payments/webhooks/staged-emails";
import { notifyTrialCancelled } from "../../lib/novu";
import { isLockTimeout } from "../../lib/db/pg-errors";
import { buildPaymentMetadata } from "../../lib/payments/checkout/schema";
import { buildApprovalMetadata } from "../../lib/payments/operations/approval-payment";
import { sanitizeRazorpayNotes } from "../../lib/payments/core/razorpay";
import { checkoutSchema, createCheckoutData } from "../../schemas/checkout";

const BUYER = "buyerUserId00000000000000000001";
const PLAN = "0196f0a0-0000-7000-8000-000000000001";
const TRIAL = "clw2222222222222222222222";
const OTHER_TRIAL = "clw4444444444444444444444";
const RENEWED = "0196f0a0-0000-7000-8000-000000000003";
const HOUR_MS = 60 * 60 * 1000;
const FUTURE = new Date(Date.now() + 72 * HOUR_MS);

type BookedType = "MENTORSHIP" | "CONSULTATION" | "TRIAL";

/** The gateway notes the checkout mint sends for this client payload. */
function checkoutNotes(
  client: Parameters<typeof createCheckoutData>[0],
): Record<string, string> {
  const validated = checkoutSchema.parse(createCheckoutData(client));
  const notes = sanitizeRazorpayNotes(buildPaymentMetadata(validated, BUYER));
  if (!notes) throw new Error("no notes");
  return notes;
}

/** The mentorship hook's payload: the period start, and a renewal source when renewing. */
const mentorshipNotes = (extra: { renewsMentorshipId?: string } = {}) =>
  checkoutNotes({
    appointmentType: AppointmentsType.MENTORSHIP,
    planId: PLAN,
    paymentGateway: "RAZORPAY",
    schedulingPeriodStartsAt: FUTURE.toISOString(),
    ...extra,
  });

/** What `mintTrialRequestOrder` passes to the approval mint: no slot times. */
const trialRequestNotes = () =>
  sanitizeRazorpayNotes({
    familiarisePaymentId: "pay1",
    ...buildApprovalMetadata(
      {
        userId: BUYER,
        appointmentType: "TRIAL",
        trialId: TRIAL,
        appointmentId: "appt-1",
        planId: PLAN,
        paymentGateway: "RAZORPAY",
      },
      { taxAmount: 0 },
    ),
  }) as Record<string, string>;

/**
 * One PENDING Payment row, as the global lookups and the transaction read it.
 * `booked` is the linked appointment's type; null is a payment with no booking yet.
 */
function primePayment(booked: BookedType | null) {
  const row = {
    id: "pay1",
    paymentIntent: "order_1",
    amountPaise: 599400,
    currency: "INR",
    paymentStatus: "PENDING",
    gatewayPaymentId: null,
    userId: BUYER,
    appointmentId: booked ? "appt-1" : null,
    appointment: booked ? { appointmentType: booked } : null,
    expiresAt: null,
    capturedAt: null,
    createdAt: new Date(),
    user: {
      id: BUYER,
      email: "b@x.com",
      name: "Buyer",
      learnerProfile: null,
    },
  };
  globalPaymentFindUnique.mockResolvedValue(row);
  tx.payment.findUnique.mockResolvedValue(row);
}

/** The appointment row every in-transaction read of it sees. */
function primeAppointment(kind: BookedType, opts: { trial?: boolean } = {}) {
  tx.appointment.findUnique.mockResolvedValue({
    id: "appt-1",
    appointmentType: kind,
    trial:
      kind === "TRIAL" && opts.trial !== false
        ? { id: TRIAL, expertProfileId: "expert-profile-1" }
        : null,
    consultation:
      kind === "CONSULTATION"
        ? {
            id: "cons-1",
            consultationPlan: { expertProfileId: "expert-profile-1" },
          }
        : null,
    mentorship:
      kind === "MENTORSHIP"
        ? {
            id: "sub-1",
            mentorshipPlan: { expertProfileId: "expert-profile-1" },
          }
        : null,
    webinar: null,
    class: null,
  });
}

function primeBooking(kind: BookedType, opts: { trial?: boolean } = {}) {
  primePayment(kind);
  primeAppointment(kind, opts);
}

const stampDescriptions = () =>
  tx.payment.updateMany.mock.calls.map(
    (call) =>
      (call as unknown as [{ data: { description?: string } }])[0].data
        .description,
  );

/** The capture confirmed: SUCCEEDED with no marker, nothing parked, the booking journal posted. */
function expectConfirmed(outcome: unknown) {
  expect(outcome).toBe("confirmed");
  expect(tx.payment.updateMany).toHaveBeenCalledWith({
    where: { id: "pay1", paymentStatus: "PENDING" },
    data: expect.objectContaining({ paymentStatus: "SUCCEEDED" }),
  });
  expect(stampDescriptions()).toEqual([undefined]);
  expect(postUnappliedReceipt).not.toHaveBeenCalled();
  expect(createEarningsFromPayment).toHaveBeenCalledWith(
    expect.objectContaining({ tx }),
  );
  expect(createAppointmentFromWebhook).not.toHaveBeenCalled();
  expectNoGatewayRead();
}

/** The one operator event a parked capture writes, in the capture's own transaction. */
function expectOneParkedEvent(reason: RegExp) {
  expect(recordSystemErrorSafe).toHaveBeenCalledTimes(1);
  expect(recordSystemErrorSafe).toHaveBeenCalledWith(
    expect.objectContaining({
      db: tx,
      category: "PAYMENT",
      correlationId: "parked-capture:pay1",
      context: expect.objectContaining({
        paymentId: "pay1",
        reason: expect.stringMatching(reason),
      }),
    }),
  );
}

/** The structured console line the parking branch prints. */
const parkedLogLine = () =>
  (console.error as Mock).mock.calls
    .map((call) => call[0])
    .filter((line): line is string => typeof line === "string")
    .map((line) => {
      try {
        return JSON.parse(line) as Record<string, unknown>;
      } catch {
        return null;
      }
    })
    .find((line) => line?.alert_priority === "P1");

/** The pin went through the existing-payment path, never the pre-mint adoption read. */
function expectNoGatewayRead() {
  expect(fetchRazorpayOrder).not.toHaveBeenCalled();
}

/** The trial the capture moved on, and the type the earnings were resolved for. */
function expectTrialScheduled(trialId: string) {
  expect(transitionTrial).toHaveBeenCalledWith(
    tx,
    expect.objectContaining({
      where: { id: trialId },
      to: TrialStatus.SCHEDULED,
      fromIn: [TrialStatus.AWAITING_PAYMENT],
      data: expect.objectContaining({ paymentId: "pay1" }),
    }),
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
  tx.mentorship.findUnique.mockResolvedValue({ status: "PENDING" });
  tx.consultation.findUnique.mockResolvedValue({
    id: "cons-1",
    status: "PENDING",
  });
  tx.trial.findUnique.mockResolvedValue({
    status: TrialStatus.AWAITING_PAYMENT,
    paymentId: null,
    mentorshipPlan: { title: "Plan" },
    expertProfile: { user: { id: "expert-1", name: "Expert" } },
    learnerProfile: { user: { id: BUYER, name: "Buyer" } },
  });
});

afterEach(() => {
  referralSavepoint.real = false;
  vi.restoreAllMocks();
});

describe("a lock timeout inside a Phase 1 savepoint fails the whole capture", () => {
  const lockTimeout = () =>
    Object.assign(new Error("canceling statement due to lock timeout"), {
      name: "DriverAdapterError",
      cause: { kind: "postgres", code: "55P03", originalCode: "55P03" },
    });

  it("from the referral capture, instead of confirming without the referral", async () => {
    primeBooking("CONSULTATION");
    referralSavepoint.real = true;
    const bookingRead = tx.payment.findUnique.getMockImplementation()!;
    // The referral's first read is the payment by id.
    tx.payment.findUnique.mockImplementation(((args: {
      where: { id?: string };
    }) =>
      args.where.id
        ? Promise.reject(lockTimeout())
        : bookingRead(args)) as never);

    const failure = await handlePaymentSuccess("order_1", {}, 599400, "pay_1")
      .then(() => null)
      .catch((err: unknown) => err);

    expect(isLockTimeout(failure)).toBe(true);
  });

  it("from the earnings, instead of deferring them outside the capture", async () => {
    primeBooking("CONSULTATION");
    createEarningsFromPayment.mockRejectedValueOnce(lockTimeout());

    const failure = await handlePaymentSuccess("order_1", {}, 599400, "pay_1")
      .then(() => null)
      .catch((err: unknown) => err);

    expect(isLockTimeout(failure)).toBe(true);
    expect(createEarningsFromPayment).toHaveBeenCalledTimes(1);
  });
});

describe("a capture on a booking that already exists", () => {
  it("confirms a mentorship whose minted notes carry the period start and no end", async () => {
    const notes = mentorshipNotes();
    expect(notes.schedulingPeriodStartsAt).toBeDefined();
    expect(notes).not.toHaveProperty("schedulingPeriodEndsAt");
    primeBooking("MENTORSHIP");

    expectConfirmed(
      await handlePaymentSuccess("order_1", notes, 599400, "pay_1"),
    );
    // The booking confirmed: its tentative slots hardened and its seat moved.
    expect(tx.appointmentOccurrence.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ data: { isTentative: false } }),
    );
    expect(transitionParticipant).toHaveBeenCalledWith(
      tx,
      { appointmentId: "appt-1", status: "HELD" },
      "CONFIRMED",
    );
  });

  it.each([
    ["the start only", () => mentorshipNotes({ renewsMentorshipId: RENEWED })],
    [
      "neither period key",
      () => {
        const notes = mentorshipNotes({ renewsMentorshipId: RENEWED });
        delete notes.schedulingPeriodStartsAt;
        return notes;
      },
    ],
  ])("confirms a renewal whose notes carry %s", async (_shape, build) => {
    const notes = build();
    expect(notes).not.toHaveProperty("schedulingPeriodEndsAt");
    primeBooking("MENTORSHIP");

    expectConfirmed(
      await handlePaymentSuccess("order_1", notes, 599400, "pay_1"),
    );
  });

  it("confirms a request-time trial order and moves the trial to SCHEDULED", async () => {
    const notes = trialRequestNotes();
    expect(notes).not.toHaveProperty("startsAt");
    primeBooking("TRIAL");

    expectConfirmed(
      await handlePaymentSuccess("order_1", notes, 599400, "pay_1"),
    );
    expectTrialScheduled(TRIAL);
  });

  it.each<BookedType>(["MENTORSHIP", "CONSULTATION"])(
    "confirms a %s capture whose notes are empty",
    async (kind) => {
      primeBooking(kind);

      expectConfirmed(
        await handlePaymentSuccess("order_1", {}, 599400, "pay_1"),
      );
      expect(planEarningsForPayment).toHaveBeenCalledWith(
        { paymentIntent: "order_1" },
        expect.any(Date),
        kind,
      );
      expect(resolvePaymentForEarnings).toHaveBeenCalledWith(
        { id: "pay1" },
        kind,
        tx,
      );
      expect(transitionTrial).not.toHaveBeenCalled();
    },
  );

  it.each<BookedType>(["TRIAL", "CONSULTATION", "MENTORSHIP"])(
    "links the %s booking's seats to the captured payment, by the booked type",
    async (kind) => {
      primeBooking(kind);

      // The notes name another kind; the booked row decides.
      expectConfirmed(
        await handlePaymentSuccess(
          "order_1",
          { appointmentType: "WEBINAR" },
          599400,
          "pay_1",
        ),
      );
      expect(tx.appointmentParticipant.updateMany).toHaveBeenCalledWith({
        where: { appointmentId: "appt-1", paymentId: null },
        data: { paymentId: "pay1" },
      });
    },
  );

  it("links no seat when the capture lands after the session started", async () => {
    primeBooking("CONSULTATION");
    tx.appointmentOccurrence.findMany.mockResolvedValueOnce([
      {
        id: "occ-1",
        startsAt: new Date(Date.now() - 60 * 60 * 1000),
        endsAt: new Date(Date.now() - 30 * 60 * 1000),
      },
    ]);

    await handlePaymentSuccess("order_1", {}, 599400, "pay_1");

    expect(tx.appointmentParticipant.updateMany).not.toHaveBeenCalledWith(
      expect.objectContaining({ data: { paymentId: "pay1" } }),
    );
  });

  it("confirms a trial capture whose notes are empty and moves the booked trial", async () => {
    primeBooking("TRIAL");

    expectConfirmed(await handlePaymentSuccess("order_1", {}, 599400, "pay_1"));
    expect(resolvePaymentForEarnings).toHaveBeenCalledWith(
      { id: "pay1" },
      "TRIAL",
      tx,
    );
    expectTrialScheduled(TRIAL);
  });

  it("confirms the booked trial when the notes name another type and trial", async () => {
    primeBooking("TRIAL");

    expectConfirmed(
      await handlePaymentSuccess(
        "order_1",
        { appointmentType: "CONSULTATION", trialId: OTHER_TRIAL },
        599400,
        "pay_1",
      ),
    );
    expectTrialScheduled(TRIAL);
    expect(transitionTrial).not.toHaveBeenCalledWith(
      tx,
      expect.objectContaining({ where: { id: OTHER_TRIAL } }),
    );
    expect(resolvePaymentForEarnings).toHaveBeenCalledWith(
      { id: "pay1" },
      "TRIAL",
      tx,
    );
  });

  it("moves no trial for a mentorship whose notes name one", async () => {
    primeBooking("MENTORSHIP");

    expectConfirmed(
      await handlePaymentSuccess(
        "order_1",
        { ...mentorshipNotes(), trialId: OTHER_TRIAL },
        599400,
        "pay_1",
      ),
    );
    expect(transitionTrial).not.toHaveBeenCalled();
  });

  it("drops an earnings forecast made for another type than the booking's", async () => {
    // The pre-transaction read saw no booking, so the forecast followed the notes.
    primeBooking("MENTORSHIP");
    globalPaymentFindUnique.mockResolvedValue({
      ...(await tx.payment.findUnique()),
      appointment: null,
    });
    planEarningsForPayment.mockResolvedValueOnce({
      resolvedPayment: {
        paymentForEarnings: { id: "pay1" },
        earningsAppointmentType: "CONSULTATION",
        expertProfileId: "expert-profile-1",
      },
    });

    expectConfirmed(
      await handlePaymentSuccess(
        "order_1",
        { appointmentType: "CONSULTATION" },
        599400,
        "pay_1",
      ),
    );
    expect(resolvePaymentForEarnings).toHaveBeenCalledWith(
      { id: "pay1" },
      "MENTORSHIP",
      tx,
    );
    expect(createEarningsFromPayment).toHaveBeenCalledWith(
      expect.objectContaining({ preplanned: undefined }),
    );
  });

  it("parks a trial booking that has no trial, saying so", async () => {
    primeBooking("TRIAL", { trial: false });

    expect(
      await handlePaymentSuccess(
        "order_1",
        trialRequestNotes(),
        599400,
        "pay_1",
      ),
    ).toBeNull();
    expect(stampDescriptions()).toEqual([
      "REQUIRES_MANUAL_RECOVERY: Trial booking appt-1 has no trial. Customer charged but booking NOT confirmed.",
    ]);
    expect(postUnappliedReceipt).toHaveBeenCalledTimes(1);
    expect(transitionTrial).not.toHaveBeenCalled();
    expect(tx.appointmentParticipant.updateMany).not.toHaveBeenCalledWith(
      expect.objectContaining({ data: { paymentId: "pay1" } }),
    );
    expect(createEarningsFromPayment).not.toHaveBeenCalled();
    expectNoGatewayRead();
    expectOneParkedEvent(/^Trial booking appt-1 has no trial$/);
    // The booking exists and is unconfirmed; the log line must not say it is missing.
    expect(parkedLogLine()).toEqual(
      expect.objectContaining({
        event: "CRITICAL_PAYMENT_BOOKING_UNCONFIRMED",
        appointment_id: "appt-1",
      }),
    );
  });

  it.each([
    ["before the transaction", true],
    ["inside the transaction", false],
  ])(
    "writes no second event when a later delivery finds the parked payment SUCCEEDED %s",
    async (_where, seenBeforeTx) => {
      primeBooking("TRIAL", { trial: false });
      const parked = {
        ...(await tx.payment.findUnique()),
        paymentStatus: "SUCCEEDED",
        gatewayPaymentId: "pay_1",
      };
      if (seenBeforeTx) globalPaymentFindUnique.mockResolvedValue(parked);
      tx.payment.findUnique.mockResolvedValue(parked);

      await handlePaymentSuccess(
        "order_1",
        trialRequestNotes(),
        599400,
        "pay_1",
      );
      expect(recordSystemErrorSafe).not.toHaveBeenCalled();
      expect(tx.payment.updateMany).not.toHaveBeenCalled();
    },
  );
});

describe("a paid trial whose time went to someone else", () => {
  const trialMoves = () =>
    transitionTrial.mock.calls.map(
      (call) => (call as unknown as [unknown, { to: TrialStatus }])[1].to,
    );

  /** The trial ended CANCELLED in the capture's commit, with its hold and seats. */
  function expectTrialReleased() {
    expect(trialMoves()).toEqual([TrialStatus.CANCELLED]);
    expect(transitionTrial).toHaveBeenCalledWith(
      tx,
      expect.objectContaining({
        where: { id: TRIAL },
        data: { pendingPaymentUrl: null, paymentDueAt: null },
      }),
    );
    expect(tx.appointment.updateMany).toHaveBeenCalledWith({
      where: { id: "appt-1", deletedAt: null },
      data: { deletedAt: expect.any(Date) },
    });
    expect(transitionParticipant).toHaveBeenCalledWith(
      tx,
      expect.objectContaining({ appointmentId: "appt-1" }),
      "CANCELLED",
    );
  }

  /** The money went back once, nothing was sold, and one notice went out. */
  function expectRefundedOnce() {
    expect(refundPayment).toHaveBeenCalledWith(
      expect.not.objectContaining({ amountPaise: expect.anything() }),
    );
    expect(postUnappliedReceipt).toHaveBeenCalledTimes(1);
    expect(createEarningsFromPayment).not.toHaveBeenCalled();
    expect(mintConsumerInvoiceBestEffort).not.toHaveBeenCalled();
    // The success email and the booked bell are staged off this read of the transaction.
    expect(loadAppointmentForEmails).not.toHaveBeenCalledWith(
      tx,
      expect.anything(),
    );
    expect(notifyTrialCancelled).toHaveBeenCalledTimes(1);
    expect(notifyTrialCancelled).toHaveBeenCalledWith(
      ["expert-1", BUYER],
      expect.anything(),
      `trial-cancelled:${TRIAL}`,
      expect.objectContaining({ tx }),
    );
    expect(flushNotificationsAfter).toHaveBeenCalledTimes(1);
  }

  beforeEach(() => {
    primeBooking("TRIAL");
    tx.appointmentParticipant.findMany.mockResolvedValue([
      { userId: BUYER },
      { userId: "expert-1" },
    ] as never);
    vi.mocked(notifyTrialCancelled).mockResolvedValue([]);
  });

  it("is cancelled in the capture's commit and refunded once, never scheduled", async () => {
    tx.appointmentOccurrence.findMany.mockResolvedValueOnce([
      {
        id: "occ-1",
        startsAt: FUTURE,
        endsAt: new Date(FUTURE.getTime() + HOUR_MS / 2),
      },
    ]);
    // The first read asks for a started hold; the second is the overlap re-check.
    tx.appointmentOccurrence.findFirst
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ id: "occ-2", appointmentId: "appt-2" });

    await handlePaymentSuccess("order_1", {}, 599400, "pay_1");

    expectTrialReleased();
    expectRefundedOnce();
    expect(refundPayment).toHaveBeenCalledTimes(1);
    expect(tx.payment.update).toHaveBeenCalledWith({
      where: { id: "pay1" },
      data: {
        description:
          "Auto-refund pending: double-booking blocked at confirmation. Booking NOT confirmed.",
      },
    });
  });

  it("is cancelled and refunded when the database refuses the overlap at commit", async () => {
    const row = await globalPaymentFindUnique();
    globalPaymentFindUnique.mockResolvedValue({
      ...row,
      appointment: { ...row.appointment, id: "appt-1", trial: { id: TRIAL } },
    });
    runTransaction.mockRejectedValueOnce(
      Object.assign(new Error("exclusion"), {
        name: "DriverAdapterError",
        cause: { kind: "postgres", code: "23P01", originalCode: "23P01" },
      }),
    );

    await handlePaymentSuccess("order_1", {}, 599400, "pay_1");

    expectTrialReleased();
    expectRefundedOnce();
    expect(refundPayment).toHaveBeenCalledTimes(1);
  });
});

describe("a capture of the wrong amount", () => {
  const WRONG = 599_300;
  /** The booking as the release and the failed-payment cleanup read it. */
  const primeHold = (
    kind: BookedType | "WEBINAR",
    trialStatus: TrialStatus = TrialStatus.AWAITING_PAYMENT,
    otherSales: { id: string }[] = [],
  ) => {
    primePayment(kind as BookedType);
    tx.appointment.findUnique.mockResolvedValue({
      id: "appt-1",
      appointmentType: kind,
      trial: kind === "TRIAL" ? { id: TRIAL, status: trialStatus } : null,
      payments: otherSales,
      occurrences: [{ id: "occ-1", isTentative: true, deletedAt: null }],
      consultation: kind === "CONSULTATION" ? { id: "cons-1" } : null,
      mentorship: null,
    });
  };
  const capture = () => handlePaymentSuccess("order_1", {}, WRONG, "pay_1");

  beforeEach(() => vi.mocked(notifyTrialCancelled).mockResolvedValue([]));

  it("frees a consultation's held session, once however often it is delivered", async () => {
    primeHold("CONSULTATION");

    expect(await capture()).toBe("amount_mismatch");
    tx.payment.findUnique.mockResolvedValue({
      ...(await tx.payment.findUnique()),
      paymentStatus: "SUCCEEDED",
    });
    expect(await capture()).toBeNull();

    expect(transitionOccurrenceCompletion).toHaveBeenCalledTimes(1);
    expect(transitionOccurrenceCompletion).toHaveBeenCalledWith(
      tx,
      expect.objectContaining({
        where: { appointmentId: "appt-1", isTentative: true, deletedAt: null },
        to: "CANCELLED",
      }),
    );
    expect(refundPayment).toHaveBeenCalledTimes(1);
  });

  it("cancels an unpaid trial and tells both parties once", async () => {
    primeHold("TRIAL");

    await capture();

    expect(transitionTrial).toHaveBeenCalledTimes(1);
    expect(transitionTrial).toHaveBeenCalledWith(
      tx,
      expect.objectContaining({
        where: { id: TRIAL },
        to: TrialStatus.CANCELLED,
      }),
    );
    expect(flushNotificationsAfter).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["an event, whose sessions every seat shares", () => primeHold("WEBINAR")],
    [
      "a trial already scheduled",
      () => primeHold("TRIAL", TrialStatus.SCHEDULED),
    ],
    [
      "a booking another payment has bought",
      () => primeHold("CONSULTATION", undefined, [{ id: "pay-other" }]),
    ],
  ])("leaves %s alone", async (_what, prime) => {
    prime();

    expect(await capture()).toBe("amount_mismatch");

    expect(transitionOccurrenceCompletion).not.toHaveBeenCalled();
    expect(transitionTrial).not.toHaveBeenCalled();
    expect(tx.appointment.updateMany).not.toHaveBeenCalled();
    expect(flushNotificationsAfter).not.toHaveBeenCalled();
  });
});

describe("a capture with no booking yet", () => {
  it("still parks the same short mentorship notes: the create path needs the period", async () => {
    // The Payment row exists and has no booking: the create path, not a pre-mint adoption.
    primePayment(null);

    expect(
      await handlePaymentSuccess("order_1", mentorshipNotes(), 599400, "pay_1"),
    ).toBeNull();
    expect(stampDescriptions()[0]).toMatch(
      /^REQUIRES_MANUAL_RECOVERY: Metadata validation failed: .*Customer charged but appointment NOT created\.$/,
    );
    expect(postUnappliedReceipt).toHaveBeenCalledTimes(1);
    expect(createAppointmentFromWebhook).not.toHaveBeenCalled();
    expect(createEarningsFromPayment).not.toHaveBeenCalled();
    expectNoGatewayRead();
    expectOneParkedEvent(/^Metadata validation failed: /);
    expect(parkedLogLine()).toEqual(
      expect.objectContaining({
        event: "CRITICAL_PAYMENT_WITHOUT_APPOINTMENT",
        appointment_id: null,
      }),
    );
  });
});
