/**
 * @vitest-environment node
 */

/**
 * A capture that lands on a webinar/class seat which is no longer there.
 *
 * The defect this pins: `leaveEventSeat` releases the seat in its own
 * transaction and only THEN calls the seat refund, which resolves the seat's
 * payment with `paymentStatus: "SUCCEEDED"`. A buyer who left before their card
 * captured therefore had nothing refunded at that instant — correct — and then
 * the capture arrived, `restampLiveEvent` passed (the event wrapper is still
 * live), the participant CAS matched zero rows, the matched count was
 * discarded, and the handler reported a successful confirmation. The buyer's
 * money was captured, the seat was gone, nothing was written down, and no sweep
 * looks for a SUCCEEDED payment whose seat is not live.
 *
 * Three cases the CAS count now distinguishes, plus the fourth the legacy
 * group-event creators needed:
 *
 *   - CONFIRMED/ATTENDED → a redelivered capture, the no-op it always was;
 *   - CANCELLED/REFUNDED → the seat is gone: refund THIS capture by intent;
 *   - no row at all → the same answer for the buyer, recorded distinctly;
 *   - a legacy capture for a FULL event → no seat is created, and the capture
 *     is refunded instead of overselling the room.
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
// The notify-me hooks are pinned by their own suites; here they stage nothing.
vi.mock("@/lib/booking/event-waitlist", () => ({
  stageSeatOpenedNotices: vi.fn(async function () {
    return { pages: [], emails: [] };
  }),
  finishSeatOpenedNotices: vi.fn(async () => undefined),
  markEventWaitlistBooked: vi.fn(async function () {
    return { count: 0 };
  }),
  expireEventWaitlist: vi.fn(async function () {
    return { expired: 0, purged: 0 };
  }),
  hasLapsedEventWaitlist: vi.fn(async () => false),
}));
vi.mock("@/lib/referrals/referral-notify", () => ({
  readCreditsApplied: vi.fn(async () => null),
  prepareCreditsAppliedEmail: vi.fn(),
  stageCreditsApplied: vi.fn(async function () {
    return {};
  }),
  stageReferralReward: vi.fn(async function () {
    return {};
  }),
}));
vi.mock("../../lib/db/serializable-retry", () => ({
  __esModule: true,
  withSerializableRetry: (fn: () => unknown) => withSerializableRetry(fn),
}));

const captureException = vi.hoisted(() => vi.fn());
vi.mock("@sentry/core", async () => await import("@sentry/nextjs"));
vi.mock("@sentry/nextjs", () => ({
  __esModule: true,
  captureException: (...a: unknown[]) => captureException(...a),
  captureMessage: vi.fn(),
}));

// ---- the Phase-1 transaction stub -------------------------------------------------
const paymentFindUnique = vi.hoisted(() => vi.fn());
const paymentUpdate = vi.hoisted(() => vi.fn().mockResolvedValue({}));
const paymentUpdateMany = vi.hoisted(() =>
  vi.fn().mockResolvedValue({ count: 1 }),
);
const appointmentFindUnique = vi.hoisted(() => vi.fn());
const participantUpdateMany = vi.hoisted(() => vi.fn());
const participantFindFirst = vi.hoisted(() => vi.fn());
const systemEventFindFirst = vi.hoisted(() => vi.fn().mockResolvedValue(null));
const webinarFindUnique = vi.hoisted(() => vi.fn());
const webinarUpdateMany = vi.hoisted(() =>
  vi.fn().mockResolvedValue({ count: 1 }),
);
const classFindUnique = vi.hoisted(() => vi.fn());
const classUpdateMany = vi.hoisted(() =>
  vi.fn().mockResolvedValue({ count: 1 }),
);
const historyCreate = vi.hoisted(() => vi.fn().mockResolvedValue({}));
const participantCreateMany = vi.hoisted(() =>
  vi.fn().mockResolvedValue({ count: 1 }),
);
const occurrenceFindMany = vi.hoisted(() => vi.fn().mockResolvedValue([]));
/** The buyer's other bookings over the seat's sessions; none by default. */
const buyerConflicts = vi.hoisted(() => vi.fn().mockResolvedValue([]));
const BUSY_THROUGHOUT = [
  {
    webinarId: null,
    classId: null,
    participants: [],
    occurrences: [{ startsAt: new Date(0), endsAt: new Date("2100-01-01") }],
  },
];
const bookingUtilizationFindUnique = vi.hoisted(() =>
  vi.fn().mockResolvedValue(null),
);
const reverseCreditsForPayment = vi.hoisted(() => vi.fn());
const notifyPaymentFailed = vi.hoisted(() => vi.fn());

/** The buyer's own row, as the seat confirmation reads it under its share lock. */
const buyerRowRead = vi.hoisted(() => vi.fn());

const txStub = await vi.hoisted(async () => ({
  $executeRaw: vi.fn(async () => 0),
  // The capture lock's setting read and the seat confirmation's locked read of the buyer's row.
  $queryRaw: (...a: unknown[]) => buyerRowRead(...a),
  payment: {
    findUnique: paymentFindUnique,
    update: paymentUpdate,
    updateMany: paymentUpdateMany,
  },
  appointment: {
    findUnique: appointmentFindUnique,
    findMany: buyerConflicts,
    update: vi.fn(),
  },
  expertProfile: {
    findUnique: vi
      .fn<() => Promise<{ id: string } | null>>()
      .mockResolvedValue(null),
  },
  appointmentParticipant: {
    createMany: participantCreateMany,
    updateMany: participantUpdateMany,
    // The capture's seat CAS returns the moved rows, for their SEAT history row.
    updateManyAndReturn: async (args: { select?: unknown }) => {
      const { select: _select, ...cas } = args;
      const res = (await participantUpdateMany(cas)) as { count?: number };
      return Array.from({ length: res?.count ?? 0 }, (_v, i) => ({
        id: `part-${i}`,
        appointmentId: "appt",
        userId: "user",
        role: "LEARNER",
      }));
    },
    findMany: vi.fn().mockResolvedValue([]),
    // Nobody else holds a place when a lapsed seat asks for one.
    count: async () => 0,
    // A seat row always carries its sold list; these seats are sold no settled session.
    findFirst: async (args: unknown) => {
      const row = (await participantFindFirst(args)) as object | null;
      return row && { sessionsSold: [1], ...row };
    },
  },
  appointmentOccurrence: {
    findMany: occurrenceFindMany,
    findFirst: vi.fn().mockResolvedValue(null),
    updateMany: vi.fn().mockResolvedValue({ count: 0 }),
  },
  systemEvent: { findFirst: systemEventFindFirst },
  webinar: { findUnique: webinarFindUnique, updateMany: webinarUpdateMany },
  class: { findUnique: classFindUnique, updateMany: classUpdateMany },
  chatChannelDirtyMark: { createMany: vi.fn() },
  bookingStatusHistory: { createMany: vi.fn(), create: historyCreate },
  paymentLeg: {
    updateMany: vi.fn().mockResolvedValue({ count: 1 }),
    findMany: vi.fn().mockResolvedValue([{ source: "CARD" }]),
  },
  bookingUtilization: { findUnique: bookingUtilizationFindUnique },
}));

const fetchRazorpayOrder = vi.hoisted(() => vi.fn());
vi.mock("../../lib/payments/core/razorpay", () => ({
  __esModule: true,
  fetchRazorpayOrder: (...a: unknown[]) => fetchRazorpayOrder(...a),
}));

vi.mock("../../lib/payments/ledger/unapplied-receipts", () => ({
  postUnappliedReceipt: vi.fn(),
}));
vi.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: {
    $transaction: async (fn: (tx: unknown) => unknown) => fn(txStub),
    payment: {
      update: vi.fn().mockResolvedValue({}),
      // `settleAutoRefundMarker` reads first: null ends it without a write.
      findUnique: vi.fn().mockResolvedValue(null),
      updateMany: vi.fn().mockResolvedValue({ count: 0 }),
    },
    // Phase 2's notification read; null keeps the plan name on its fallback.
    appointment: { findUnique: vi.fn().mockResolvedValue(null) },
    appointmentOccurrence: { findFirst: vi.fn().mockResolvedValue(null) },
  },
}));

vi.mock("../../lib/payments/billing/consumer-invoice", () => ({
  __esModule: true,
  mintConsumerInvoiceBestEffort: vi
    .fn()
    .mockResolvedValue({ consumerInvoiceId: null }),
}));

const refundPayment = vi.hoisted(() =>
  vi.fn().mockResolvedValue({ refundId: "rfnd-1" }),
);
vi.mock("../../lib/payments/operations/refund", () => ({
  __esModule: true,
  refundPayment: (...a: unknown[]) => refundPayment(...a),
}));

const refundBookingPayment = vi.hoisted(() =>
  vi.fn().mockResolvedValue({ refundId: "rfnd-2" }),
);
vi.mock("../../lib/payments/operations/booking-refund", () => ({
  __esModule: true,
  refundBookingPayment: (...a: unknown[]) => refundBookingPayment(...a),
}));

const stampOwedOrHeld = vi.hoisted(() => vi.fn());
const driveRefundOwed = vi.hoisted(() => vi.fn());
vi.mock("../../lib/payments/operations/refund-owed", () => ({
  __esModule: true,
  stampOwedOrHeld: (...a: unknown[]) => stampOwedOrHeld(...a),
  driveRefundOwed: (...a: unknown[]) => driveRefundOwed(...a),
}));

const getWebinarCapacity = vi.hoisted(() => vi.fn());
const getClassCapacity = vi.hoisted(() => vi.fn());
vi.mock("../../lib/events/capacity", () => ({
  __esModule: true,
  getWebinarCapacity: (...a: unknown[]) => getWebinarCapacity(...a),
  getClassCapacity: (...a: unknown[]) => getClassCapacity(...a),
  effectiveMaxParticipants: () => 10,
}));

const recordSystemErrorSafe = vi.hoisted(() =>
  vi.fn().mockResolvedValue(undefined),
);
vi.mock("../../lib/enterprise/system-events", () => ({
  __esModule: true,
  recordSystemError: vi.fn().mockResolvedValue(undefined),
  recordSystemErrorSafe: (...a: unknown[]) => recordSystemErrorSafe(...a),
}));

vi.mock("../../lib/payments/payouts", () => ({
  __esModule: true,
  createEarningsFromPayment: vi.fn(),
  planEarningsForPayment: vi.fn(async () => null),
  resolvePaymentForEarnings: vi.fn().mockResolvedValue(null),
}));
vi.mock("../../lib/email", () => ({
  __esModule: true,
  attempt: vi.fn(),
  attemptStaged: vi.fn(),
  stage: vi.fn(),
  stageAppointmentBookedEmail: vi.fn(),
  stageRenderFailure: vi.fn(),
  prepareAppointmentBookedEmail: vi.fn(),
  renderPaymentFailedEmail: vi.fn(),
  renderPaymentSuccessEmail: vi.fn(),
  EMAIL_BUDGET_MS: { WEBHOOK: 1 },
}));
vi.mock("../../lib/novu", () => ({
  __esModule: true,
  attemptTrigger: vi.fn(),
  notifyPaymentSuccess: vi.fn(),
  notifyPaymentFailed: (...a: unknown[]) => notifyPaymentFailed(...a),
  notifyAppointmentBooked: vi.fn(),
}));
vi.mock("../../lib/referrals/service", () => ({
  __esModule: true,
  reverseCreditsForPayment: (...a: unknown[]) => reverseCreditsForPayment(...a),
}));
vi.mock("../../lib/stream-logger", () => ({
  __esModule: true,
  streamLogger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
vi.mock("../../schemas/webhooks/metadata", () => ({
  __esModule: true,
  normalizeLegacySlotKeys: (m: unknown) => m,
  validateWebhookMetadata: vi.fn(),
}));

import {
  finishSeatOpenedNotices,
  stageSeatOpenedNotices,
} from "@/lib/booking/event-waitlist";
import {
  confirmExistingAppointment,
  handlePaymentFailure,
  handlePaymentSuccess,
  refundLateCapture,
} from "../../lib/payments/webhooks/handlers";
import { resolvePaymentForEarnings } from "../../lib/payments/payouts";
import prisma from "../../lib/prisma";
import { validateWebhookMetadata } from "../../schemas/webhooks/metadata";
import {
  COHOST,
  eventAppointment,
  HOST,
  occupancyDb,
} from "../fixtures/draft-hold-world";
import type { Row } from "../fixtures/mem-db";

const markerRow = prisma.payment.findUnique as unknown as Mock;
const markerSettle = prisma.payment.updateMany as unknown as Mock;
const markerOverwrite = prisma.payment.update as unknown as Mock;

const BUYER = "user-1";
const WEBINAR = "web-1";
const APPOINTMENT = "appt-web-1";

const HOUR_MS = 3_600_000;
/** One session row of the event, `startsInHours` from now and an hour long. */
function session(startsInHours: number, ordinal = 1) {
  const startsAt = new Date(Date.now() + startsInHours * HOUR_MS);
  return {
    ordinal,
    startsAt,
    endsAt: new Date(startsAt.getTime() + HOUR_MS),
    completionStatus: "SCHEDULED",
  };
}

const WEBINAR_METADATA = {
  appointmentType: "WEBINAR",
  userId: BUYER,
  planId: "plan-1",
  eventId: WEBINAR,
};
const CLASS_METADATA = {
  appointmentType: "CLASS",
  userId: BUYER,
  planId: "plan-1",
  eventId: "class-1",
};

/** The NEW-FLOW shape: checkout created the seat, so the payment is linked. */
function pendingSeatPayment(over: Record<string, unknown> = {}) {
  return {
    id: "pay-1",
    paymentIntent: "order-1",
    amountPaise: 10000,
    paymentStatus: "PENDING",
    userId: BUYER,
    currency: "INR",
    expiresAt: null,
    appointmentId: APPOINTMENT,
    user: {
      id: BUYER,
      email: "b@x.com",
      name: "Buyer",
      learnerProfile: { id: "learner-1" },
    },
    ...over,
  };
}

function liveWebinarAppointment() {
  return {
    id: APPOINTMENT,
    consultation: null,
    mentorship: null,
    class: null,
    webinar: { id: WEBINAR },
  };
}

/** Legacy creators read the event, not the appointment the capture confirms. */
function liveWebinarRow(over: Record<string, unknown> = {}) {
  return {
    id: WEBINAR,
    status: "SCHEDULED",
    maxParticipants: null,
    webinarPlan: {
      maxParticipants: 10,
      expertProfile: { userId: "host-1" },
    },
    appointment: {
      id: APPOINTMENT,
      occurrences: [{ id: "occ-1" }],
      participants: [{ userId: "someone-else" }],
    },
    ...over,
  };
}

function liveClassRow(over: Record<string, unknown> = {}) {
  return {
    id: "class-1",
    status: "SCHEDULED",
    maxParticipants: null,
    classPlan: {
      maxParticipants: 10,
      expertProfile: { userId: "host-1" },
    },
    appointment: {
      id: APPOINTMENT,
      occurrences: [{ id: "occ-1" }],
      participants: [{ userId: "someone-else" }],
    },
    ...over,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  paymentUpdate.mockResolvedValue({});
  paymentUpdateMany.mockResolvedValue({ count: 1 });
  historyCreate.mockResolvedValue({});
  participantCreateMany.mockResolvedValue({ count: 1 });
  systemEventFindFirst.mockResolvedValue(null);
  webinarUpdateMany.mockResolvedValue({ count: 1 });
  classUpdateMany.mockResolvedValue({ count: 1 });
  // A capture that finds its seat: the CAS promotes the HELD row.
  participantUpdateMany.mockResolvedValue({ count: 1 });
  participantFindFirst.mockResolvedValue(null);
  recordSystemErrorSafe.mockResolvedValue(undefined);
  refundPayment.mockResolvedValue({ refundId: "rfnd-1" });
  refundBookingPayment.mockResolvedValue({ refundId: "rfnd-2" });
  getWebinarCapacity.mockReturnValue({
    max: 10,
    registered: 1,
    remaining: 9,
    isFull: false,
  });
  getClassCapacity.mockReturnValue({
    max: 10,
    registered: 1,
    remaining: 9,
    isFull: false,
  });
  webinarFindUnique.mockResolvedValue({
    status: "SCHEDULED",
    appointment: { id: APPOINTMENT },
  });
  classFindUnique.mockResolvedValue({
    status: "SCHEDULED",
    appointment: { id: APPOINTMENT, deletedAt: null },
    classPlan: {
      pricePaise: 10000,
      totalSessions: 2,
      lateJoinUntilSession: null,
    },
  });
  // An event still on sale: its sessions are ahead and the buyer is free.
  occurrenceFindMany.mockResolvedValue([session(24, 1), session(48, 2)]);
  buyerConflicts.mockResolvedValue([]);
  buyerRowRead.mockResolvedValue([{ erasedAt: null }]);
  appointmentFindUnique.mockResolvedValue(liveWebinarAppointment());
  paymentFindUnique.mockResolvedValue(pendingSeatPayment());
  (validateWebhookMetadata as Mock).mockReturnValue(WEBINAR_METADATA);
});

// ---------------------------------------------------------------------------
// Part A — the seat CAS count, read instead of discarded.
// ---------------------------------------------------------------------------
describe("a capture whose seat is not there any more", () => {
  it("a RELEASED seat is reported and THIS capture is refunded by intent", async () => {
    participantUpdateMany.mockResolvedValue({ count: 0 });
    participantFindFirst.mockResolvedValue({
      id: "part-1",
      status: "CANCELLED",
      paymentId: "pay-1",
    });
    paymentFindUnique.mockResolvedValue(pendingSeatPayment());

    const outcome = await handlePaymentSuccess(
      "order-1",
      WEBINAR_METADATA as unknown as Record<string, string>,
      10000,
    );

    expect(outcome).toBe("confirmed");
    // The seat CAS was attempted exactly once, on the HELD seat — and its zero
    // count is what routed the capture to a refund rather than a quiet success.
    expect(participantUpdateMany).toHaveBeenCalledTimes(1);
    expect(participantUpdateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          AND: expect.arrayContaining([
            expect.objectContaining({ userId: BUYER, status: "HELD" }),
          ]),
        }),
        data: { status: "CONFIRMED" },
      }),
    );
    expect(refundBookingPayment).toHaveBeenCalledTimes(1);
    expect(refundBookingPayment).toHaveBeenCalledWith(
      expect.objectContaining({
        paymentId: "pay-1",
        dedupeKey: "capture-unseated:pay-1",
      }),
    );
    // The generic door is the org-unaware one; a released SEAT must not use it.
    expect(refundPayment).not.toHaveBeenCalled();
    // The durable ops row rides the transaction that decided the refund.
    expect(recordSystemErrorSafe).toHaveBeenCalledWith(
      expect.objectContaining({
        db: txStub,
        err: expect.objectContaining({ message: "CAPTURE_AFTER_SEAT_RELEASE" }),
        context: expect.objectContaining({
          participantId: "part-1",
          seatStatus: "CANCELLED",
          seatPaymentId: "pay-1",
        }),
      }),
    );
    // The marker is what retry-auto-refunds re-drives if the refund dies.
    expect(paymentUpdate).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          description: expect.stringContaining(
            "Auto-refund pending: capture landed after the seat was released",
          ),
        }),
      }),
    );
  });

  it("a second delivery of the same capture refunds nothing again", async () => {
    participantUpdateMany.mockResolvedValue({ count: 0 });
    participantFindFirst.mockResolvedValue({
      id: "part-1",
      status: "CANCELLED",
      paymentId: "pay-1",
    });
    // First delivery finds the row PENDING and claims it; the redelivery finds
    // it SUCCEEDED, which is the idempotency short-circuit.
    paymentFindUnique
      .mockResolvedValueOnce(pendingSeatPayment())
      .mockResolvedValue(pendingSeatPayment({ paymentStatus: "SUCCEEDED" }));

    await handlePaymentSuccess(
      "order-1",
      WEBINAR_METADATA as unknown as Record<string, string>,
      10000,
    );
    const replay = await handlePaymentSuccess(
      "order-1",
      WEBINAR_METADATA as unknown as Record<string, string>,
      10000,
    );

    expect(replay).toBeNull();
    expect(refundBookingPayment).toHaveBeenCalledTimes(1);
    // The replay never reaches the seat arm at all: the payment-status claim is
    // upstream of it and the claim is a CAS, so the second delivery sees a
    // SUCCEEDED row and stops.
    expect(participantUpdateMany).toHaveBeenCalledTimes(1);
  });

  it("a seat already CONFIRMED stays a no-op: no refund, no ops row", async () => {
    // The CAS misses because the row is already live, not because it is gone.
    participantUpdateMany.mockResolvedValue({ count: 0 });
    participantFindFirst.mockResolvedValue({
      id: "part-1",
      status: "CONFIRMED",
      paymentId: "pay-1",
    });

    const result = await confirmExistingAppointment(
      txStub as never,
      APPOINTMENT,
      BUYER,
    );

    expect(result).toEqual({ capturedAfterTerminal: false });
    expect(recordSystemErrorSafe).not.toHaveBeenCalled();
  });

  it("a seat with no row at all is refunded and reported distinctly", async () => {
    participantUpdateMany.mockResolvedValue({ count: 0 });
    participantFindFirst.mockResolvedValue(null);

    const result = await confirmExistingAppointment(
      txStub as never,
      APPOINTMENT,
      BUYER,
    );

    expect(result).toEqual({ capturedAfterTerminal: true, seatReleased: true });
    expect(recordSystemErrorSafe).toHaveBeenCalledWith(
      expect.objectContaining({
        context: expect.objectContaining({
          reason: expect.stringContaining("no participant row exists"),
        }),
      }),
    );
  });

  it("the ops row is written once per seat, however often the branch is re-driven", async () => {
    participantUpdateMany.mockResolvedValue({ count: 0 });
    participantFindFirst.mockResolvedValue({
      id: "part-1",
      status: "REFUNDED",
      paymentId: "pay-1",
    });
    // The orphan re-drive sweep re-enters this branch on a seat already
    // refunded; only the first run may say so.
    systemEventFindFirst.mockResolvedValueOnce(null).mockResolvedValue({
      id: "ev-1",
    });

    await confirmExistingAppointment(txStub as never, APPOINTMENT, BUYER);
    await confirmExistingAppointment(txStub as never, APPOINTMENT, BUYER);

    expect(recordSystemErrorSafe).toHaveBeenCalledTimes(1);
  });

  it("a class seat under the same rule is reported the same way", async () => {
    appointmentFindUnique.mockResolvedValue({
      id: APPOINTMENT,
      consultation: null,
      mentorship: null,
      webinar: null,
      class: { id: "class-1" },
    });
    participantUpdateMany.mockResolvedValue({ count: 0 });
    participantFindFirst.mockResolvedValue({
      id: "part-2",
      status: "CANCELLED",
      paymentId: "pay-1",
    });

    const result = await confirmExistingAppointment(
      txStub as never,
      APPOINTMENT,
      BUYER,
    );

    expect(result).toEqual({ capturedAfterTerminal: true, seatReleased: true });
  });
});

// A HELD seat is promoted only while checkout would still sell it to this buyer.
describe("a capture that lands when checkout would no longer sell the seat", () => {
  const classAppointment = {
    id: APPOINTMENT,
    consultation: null,
    mentorship: null,
    webinar: null,
    class: { id: "class-1" },
  };
  const released = { capturedAfterTerminal: true, seatReleased: true };
  const cancelledHeldSeat = expect.objectContaining({
    where: expect.objectContaining({
      AND: expect.arrayContaining([
        expect.objectContaining({ userId: BUYER, status: "HELD" }),
      ]),
    }),
    data: { status: "CANCELLED" },
  });
  const promoted = expect.objectContaining({ data: { status: "CONFIRMED" } });
  const confirm = () =>
    confirmExistingAppointment(txStub as never, APPOINTMENT, BUYER);

  // The re-read after the release finds the seat this capture just cancelled.
  beforeEach(() => {
    participantFindFirst.mockResolvedValue({
      id: "part-1",
      status: "CANCELLED",
      paymentId: "pay-1",
    });
  });

  it("a webinar whose session has ended releases the HELD seat and refunds in full", async () => {
    occurrenceFindMany.mockResolvedValue([session(-3)]);

    const outcome = await handlePaymentSuccess(
      "order-1",
      WEBINAR_METADATA as unknown as Record<string, string>,
      10000,
    );

    expect(outcome).toBe("confirmed");
    expect(participantUpdateMany).toHaveBeenCalledWith(cancelledHeldSeat);
    expect(participantUpdateMany).not.toHaveBeenCalledWith(promoted);
    // No amount named: the booking door refunds the whole refundable balance.
    expect(refundBookingPayment).toHaveBeenCalledWith({
      paymentId: "pay-1",
      reason: "capture after seat release",
      initiatedByUserId: null,
      dedupeKey: "capture-unseated:pay-1",
    });
    expect(recordSystemErrorSafe).toHaveBeenCalledWith(
      expect.objectContaining({
        db: txStub,
        context: expect.objectContaining({
          reason: expect.stringContaining("has ended"),
        }),
      }),
    );
  });

  it("a COMPLETED webinar is not sold, whatever its session row says", async () => {
    webinarFindUnique.mockResolvedValue({ status: "COMPLETED" });
    expect(await confirm()).toEqual(released);
    expect(participantUpdateMany).not.toHaveBeenCalledWith(promoted);
  });

  it("a class past its enrolment cutoff is not sold", async () => {
    appointmentFindUnique.mockResolvedValue(classAppointment);
    // Session 1 has started and the host allows no late join.
    occurrenceFindMany.mockResolvedValue([session(-0.5, 1), session(24, 2)]);
    expect(await confirm()).toEqual(released);
    expect(participantUpdateMany).toHaveBeenCalledWith(cancelledHeldSeat);
  });

  it("a class still open to a late join confirms the seat", async () => {
    appointmentFindUnique.mockResolvedValue(classAppointment);
    classFindUnique.mockResolvedValue({
      status: "SCHEDULED",
      classPlan: {
        pricePaise: 10000,
        totalSessions: 2,
        lateJoinUntilSession: 2,
      },
    });
    occurrenceFindMany.mockResolvedValue([session(-0.5, 1), session(24, 2)]);
    expect(await confirm()).toEqual({ capturedAfterTerminal: false });
    expect(participantUpdateMany).toHaveBeenCalledWith(promoted);
  });

  it("a buyer with another live booking at that time is refunded, not double-booked", async () => {
    buyerConflicts.mockResolvedValue(BUSY_THROUGHOUT);
    expect(await confirm()).toEqual(released);
    expect(participantUpdateMany).toHaveBeenCalledWith(cancelledHeldSeat);
    // The buyer's own seat on this event is not a conflict with itself.
    expect(buyerConflicts).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          AND: expect.arrayContaining([{ NOT: { id: { in: [APPOINTMENT] } } }]),
        }),
      }),
    );
  });

  describe("a class buyer who is busy during one session", () => {
    /** Session 1 is under way; the late joiner was sold sessions 2 and 3. */
    const busyDuring = (busy: ReturnType<typeof session>) => {
      appointmentFindUnique.mockResolvedValue(classAppointment);
      classFindUnique.mockResolvedValue({
        classPlan: {
          pricePaise: 10000,
          totalSessions: 3,
          lateJoinUntilSession: 2,
        },
      });
      occurrenceFindMany.mockResolvedValue([
        session(-0.5, 1),
        session(24, 2),
        session(48, 3),
      ]);
      participantFindFirst.mockResolvedValue({
        id: "part-1",
        status: "CANCELLED",
        paymentId: "pay-1",
        sessionsSold: [2, 3],
      });
      buyerConflicts.mockImplementation(
        occupancyDb(
          [{ ...eventAppointment({ status: "SCHEDULED", sessions: [busy] }) }],
          [],
        ).appointment.findMany,
      );
      txStub.expertProfile.findUnique.mockResolvedValue({ id: HOST.profileId });
    };
    afterEach(() => txStub.expertProfile.findUnique.mockResolvedValue(null));

    it("seats them when it is a session they never bought", async () => {
      busyDuring(session(-0.5));
      expect(await confirm()).toEqual({ capturedAfterTerminal: false });
      expect(participantUpdateMany).toHaveBeenCalledWith(promoted);
    });

    it("refunds them when it is a session they bought, in one calendar read", async () => {
      buyerConflicts.mockClear();
      busyDuring(session(48));
      expect(await confirm()).toEqual(released);
      expect(participantUpdateMany).not.toHaveBeenCalledWith(promoted);
      expect(buyerConflicts).toHaveBeenCalledTimes(1);
    });
  });

  describe("a buyer who is an expert, against a draft class's session at the seat's time", () => {
    const seatSession = session(24);
    /** The buyer reads as `who`; their calendar is the draft, answered by the conflict read's own where. */
    const buyerIs = (who: typeof HOST, draftSession: Row = {}) => {
      txStub.expertProfile.findUnique.mockResolvedValue({ id: who.profileId });
      occurrenceFindMany.mockResolvedValue([seatSession]);
      buyerConflicts.mockImplementation(
        occupancyDb(
          [
            eventAppointment({
              cohostProfileIds: [COHOST.profileId],
              sessions: [
                {
                  startsAt: seatSession.startsAt,
                  endsAt: seatSession.endsAt,
                  ...draftSession,
                },
              ],
            }),
          ],
          [],
        ).appointment.findMany,
      );
    };
    afterEach(() => txStub.expertProfile.findUnique.mockResolvedValue(null));

    it.each([
      ["hosts the draft", HOST],
      ["is an accepted co-host of the draft", COHOST],
    ])("refunds the seat when the buyer %s", async (_who, who) => {
      buyerIs(who);
      expect(await confirm()).toEqual(released);
      expect(participantUpdateMany).toHaveBeenCalledWith(cancelledHeldSeat);
      expect(participantUpdateMany).not.toHaveBeenCalledWith(promoted);
    });

    it("confirms the seat when the draft's session is tentative", async () => {
      buyerIs(HOST, { isTentative: true });
      expect(await confirm()).toEqual({ capturedAfterTerminal: false });
      expect(participantUpdateMany).toHaveBeenCalledWith(promoted);
    });

    it("confirms the seat when the draft's session is at another time", async () => {
      const later = session(72);
      buyerIs(HOST, { startsAt: later.startsAt, endsAt: later.endsAt });
      expect(await confirm()).toEqual({ capturedAfterTerminal: false });
      expect(participantUpdateMany).toHaveBeenCalledWith(promoted);
    });
  });

  it("a buyer erased since checkout is not seated: the HELD seat is released, the capture refunded, and no earning is reached", async () => {
    buyerRowRead.mockResolvedValue([{ erasedAt: new Date() }]);

    const outcome = await handlePaymentSuccess(
      "order-1",
      WEBINAR_METADATA as unknown as Record<string, string>,
      10000,
    );

    expect(outcome).toBe("confirmed");
    expect(participantUpdateMany).toHaveBeenCalledWith(cancelledHeldSeat);
    expect(participantUpdateMany).not.toHaveBeenCalledWith(promoted);
    expect(refundBookingPayment).toHaveBeenCalledWith({
      paymentId: "pay-1",
      reason: "capture after seat release",
      initiatedByUserId: null,
      dedupeKey: "capture-unseated:pay-1",
    });
    expect(resolvePaymentForEarnings).not.toHaveBeenCalled();
    expect(recordSystemErrorSafe).toHaveBeenCalledWith(
      expect.objectContaining({
        db: txStub,
        context: expect.objectContaining({
          reason: expect.stringContaining("erased"),
        }),
      }),
    );
  });

  it("a redelivery for a seat already CONFIRMED on an ended event stays a no-op", async () => {
    occurrenceFindMany.mockResolvedValue([session(-3)]);
    participantUpdateMany.mockResolvedValue({ count: 0 });
    participantFindFirst.mockResolvedValue({
      id: "part-1",
      status: "CONFIRMED",
      paymentId: "pay-1",
    });
    expect(await confirm()).toEqual({ capturedAfterTerminal: false });
    expect(recordSystemErrorSafe).not.toHaveBeenCalled();
  });
});

describe("the auto-refund marker on a released seat", () => {
  beforeEach(() => {
    participantUpdateMany.mockResolvedValue({ count: 0 });
    participantFindFirst.mockResolvedValue({
      id: "part-1",
      status: "CANCELLED",
      paymentId: "pay-1",
    });
    markerRow.mockResolvedValue({
      description:
        "Auto-refund pending: capture landed after the seat was released",
    });
    markerSettle.mockResolvedValue({ count: 1 });
  });
  afterEach(() => markerRow.mockResolvedValue(null));

  const deliver = () =>
    handlePaymentSuccess(
      "order-1",
      WEBINAR_METADATA as unknown as Record<string, string>,
      10000,
    );

  it("is settled once the refund succeeds", async () => {
    await deliver();
    expect(markerSettle).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ id: "pay-1" }),
      }),
    );
  });

  it("survives a refund that throws, so retry-auto-refunds re-drives it", async () => {
    refundBookingPayment.mockRejectedValueOnce(new Error("gateway timeout"));
    await deliver();
    expect(refundBookingPayment).toHaveBeenCalledTimes(1);
    expect(markerSettle).not.toHaveBeenCalled();
  });
});

// A hold still live when the gateway took the money is honoured: only an ended event or a busy buyer refunds.
describe("a capture the gateway took while the seat's hold was live", () => {
  const MIN_MS = 60_000;
  const classAppointment = {
    id: APPOINTMENT,
    consultation: null,
    mentorship: null,
    webinar: null,
    class: { id: "class-1" },
  };
  const released = { capturedAfterTerminal: true, seatReleased: true };
  const promoted = expect.objectContaining({ data: { status: "CONFIRMED" } });
  const cancelled = expect.objectContaining({ data: { status: "CANCELLED" } });
  /** Paid at 09:58, session 1 started at 10:00 with no late join, processed at 10:01; the hold runs to 10:10. */
  const paidBeforeTheStart = () => {
    appointmentFindUnique.mockResolvedValue(classAppointment);
    occurrenceFindMany.mockResolvedValue([session(-1 / 60, 1), session(24, 2)]);
    paymentFindUnique.mockResolvedValue(
      pendingSeatPayment({ expiresAt: new Date(Date.now() + 9 * MIN_MS) }),
    );
    participantFindFirst.mockResolvedValue({
      id: "part-1",
      status: "CANCELLED",
      paymentId: "pay-1",
    });
    return new Date(Date.now() - 3 * MIN_MS);
  };
  const capture = (capturedAt?: Date) =>
    handlePaymentSuccess(
      "order-1",
      CLASS_METADATA as unknown as Record<string, string>,
      10000,
      "pay_gw_1",
      capturedAt
        ? { captureTime: { kind: "signed_event", at: capturedAt } }
        : undefined,
    );

  it("seats a buyer who paid at 09:58 for a class that started at 10:00, processed at 10:01", async () => {
    const paidAt = paidBeforeTheStart();

    expect(await capture(paidAt)).toBe("confirmed");

    expect(participantUpdateMany).toHaveBeenCalledWith(promoted);
    expect(participantUpdateMany).not.toHaveBeenCalledWith(cancelled);
    expect(refundBookingPayment).not.toHaveBeenCalled();
  });

  it("with no gateway time the processing time decides: enrolment has closed, so it refunds", async () => {
    paidBeforeTheStart();

    await capture();

    expect(participantUpdateMany).toHaveBeenCalledWith(cancelled);
    expect(participantUpdateMany).not.toHaveBeenCalledWith(promoted);
    expect(refundBookingPayment).toHaveBeenCalledTimes(1);
  });

  it("a gateway time later than the hold deadline is not inside the hold", async () => {
    paidBeforeTheStart();

    await capture(new Date(Date.now() + 10 * MIN_MS));

    expect(participantUpdateMany).not.toHaveBeenCalledWith(promoted);
    expect(refundBookingPayment).toHaveBeenCalledTimes(1);
  });

  const confirmPaidInsideHold = () =>
    confirmExistingAppointment(txStub as never, APPOINTMENT, BUYER, {
      paidInsideHold: true,
    });

  it("still refunds in full when the class has ended", async () => {
    paidBeforeTheStart();
    occurrenceFindMany.mockResolvedValue([session(-48, 1), session(-24, 2)]);

    expect(await confirmPaidInsideHold()).toEqual(released);
    expect(participantUpdateMany).not.toHaveBeenCalledWith(promoted);
  });

  it("still refunds in full when a webinar is over", async () => {
    occurrenceFindMany.mockResolvedValue([session(-3)]);
    participantFindFirst.mockResolvedValue({
      id: "part-1",
      status: "CANCELLED",
      paymentId: "pay-1",
    });

    expect(await confirmPaidInsideHold()).toEqual(released);
  });

  it("still refunds in full when the buyer has another live booking at that time", async () => {
    paidBeforeTheStart();
    buyerConflicts.mockResolvedValue(BUSY_THROUGHOUT);

    expect(await confirmPaidInsideHold()).toEqual(released);
    expect(participantUpdateMany).not.toHaveBeenCalledWith(promoted);
  });
});

/** Session 1 is over, session 2 began 10 minutes ago and sessions 3 and 4 are ahead; the seat was sold 2 to 4 and its hold lapsed 5 minutes ago. */
describe("a class payment taken after its hold lapsed", () => {
  const MIN_MS = 60_000;
  const promoted = expect.objectContaining({ data: { status: "CONFIRMED" } });
  const minutesAgo = (n: number) => new Date(Date.now() - n * MIN_MS);
  const sessions = () =>
    [session(-3, 1), session(-1 / 6, 2), session(24, 3), session(48, 4)].map(
      (s) => ({ ...s, id: `occ-${s.ordinal}` }),
    );
  const seatSold = (sessionsSold: number[]) =>
    participantFindFirst.mockResolvedValue({
      id: "part-1",
      status: "CANCELLED",
      paymentId: "pay-1",
      sessionsSold,
    });
  beforeEach(() => {
    stampOwedOrHeld.mockResolvedValue(null);
    appointmentFindUnique.mockResolvedValue({
      id: APPOINTMENT,
      consultation: null,
      mentorship: null,
      webinar: null,
      class: { id: "class-1" },
    });
    classFindUnique.mockResolvedValue({
      status: "SCHEDULED",
      classPlan: {
        pricePaise: 10000,
        totalSessions: 4,
        lateJoinUntilSession: 4,
        maxParticipants: 10,
      },
    });
    occurrenceFindMany.mockImplementation(async () => sessions());
    paymentFindUnique.mockResolvedValue(
      pendingSeatPayment({ expiresAt: minutesAgo(5), amountPaise: 9000 }),
    );
    seatSold([2, 3, 4]);
  });
  afterEach(() => occurrenceFindMany.mockReset());

  const capture = (paidAt?: Date) =>
    handlePaymentSuccess(
      "order-1",
      CLASS_METADATA as unknown as Record<string, string>,
      9000,
      "pay_gw_1",
      paidAt
        ? { captureTime: { kind: "signed_event", at: paidAt } }
        : undefined,
    );
  const owedForSession2 = {
    paymentId: "pay-1",
    amountPaise: 3000,
    key: "occ:occ-2:pay:pay-1",
    reason: "class session 2 had started before the payment",
  };

  it("keeps the seat and owes only the share of the session that had started, in the capture's transaction", async () => {
    expect(await capture(minutesAgo(1))).toBe("confirmed");

    expect(participantUpdateMany).toHaveBeenCalledWith(promoted);
    expect(stampOwedOrHeld).toHaveBeenCalledTimes(1);
    expect(stampOwedOrHeld).toHaveBeenCalledWith(txStub, owedForSession2);
    // Sent once the capture committed; a failure is left to the owed-refund sweep.
    expect(driveRefundOwed).toHaveBeenCalledTimes(1);
    expect(driveRefundOwed).toHaveBeenCalledWith(owedForSession2);
    expect(refundBookingPayment).not.toHaveBeenCalled();
    expect(refundPayment).not.toHaveBeenCalled();
  });

  it("owes nothing when the money was taken inside the hold, although session 2 had started", async () => {
    expect(await capture(minutesAgo(6))).toBe("confirmed");

    expect(participantUpdateMany).toHaveBeenCalledWith(promoted);
    expect(stampOwedOrHeld).not.toHaveBeenCalled();
    expect(driveRefundOwed).not.toHaveBeenCalled();
  });

  it("owes nothing when session 2 started only after the money was taken", async () => {
    paymentFindUnique.mockResolvedValue(
      pendingSeatPayment({ expiresAt: minutesAgo(20), amountPaise: 9000 }),
    );

    expect(await capture(minutesAgo(12))).toBe("confirmed");

    expect(participantUpdateMany).toHaveBeenCalledWith(promoted);
    expect(stampOwedOrHeld).not.toHaveBeenCalled();
  });

  it("releases the seat and refunds in full when every session it was sold had started", async () => {
    seatSold([2]);

    await capture(minutesAgo(1));

    expect(participantUpdateMany).not.toHaveBeenCalledWith(promoted);
    expect(stampOwedOrHeld).not.toHaveBeenCalled();
    expect(refundBookingPayment).toHaveBeenCalledTimes(1);
    expect(refundBookingPayment).toHaveBeenCalledWith(
      expect.objectContaining({ dedupeKey: "capture-unseated:pay-1" }),
    );
  });

  it("seats a buyer who is busy only during the session it returns", async () => {
    await capture(minutesAgo(1));

    const windows = JSON.stringify(buyerConflicts.mock.calls);
    const [, second, third] = sessions();
    expect(windows).toContain(third.endsAt.toISOString().slice(0, 16));
    expect(windows).not.toContain(second.endsAt.toISOString().slice(0, 16));
  });

  it("a second delivery of the same capture owes nothing again", async () => {
    paymentFindUnique.mockResolvedValue(
      pendingSeatPayment({
        paymentStatus: "SUCCEEDED",
        expiresAt: minutesAgo(5),
        amountPaise: 9000,
      }),
    );

    await capture(minutesAgo(1));

    expect(stampOwedOrHeld).not.toHaveBeenCalled();
    expect(driveRefundOwed).not.toHaveBeenCalled();
  });
});

// The post-commit marker writers replace only the pending marker they read.
describe("a post-commit marker writer", () => {
  const STUCK =
    "Auto-refund stuck: capture amount 9000p ≠ expected 10000p. Booking NOT confirmed.";
  const PENDING =
    "Auto-refund pending: capture landed on a EXPIRED payment whose hold was already released. Booking NOT confirmed.";
  afterEach(() => markerRow.mockResolvedValue(null));

  it("the late-capture refund leaves a stuck marker as the retry sweep wrote it", async () => {
    markerRow.mockResolvedValue({ description: STUCK });

    await refundLateCapture({
      paymentId: "pay-1",
      releasedBy: "payment EXPIRED",
    });

    expect(markerOverwrite).not.toHaveBeenCalled();
    expect(markerSettle).not.toHaveBeenCalled();
  });

  it("the late-capture refund settles a pending marker by compare-and-set on it, keeping its reason", async () => {
    markerRow.mockResolvedValue({ description: PENDING });

    await refundLateCapture({
      paymentId: "pay-1",
      releasedBy: "payment EXPIRED",
    });

    expect(markerOverwrite).not.toHaveBeenCalled();
    expect(markerSettle).toHaveBeenCalledWith({
      where: { id: "pay-1", description: PENDING },
      data: {
        description:
          "Auto-refunded: capture landed on a EXPIRED payment whose hold was already released. Booking NOT confirmed.",
      },
    });
  });

  it("the amount-mismatch refund leaves a stuck marker as the retry sweep wrote it", async () => {
    markerRow.mockResolvedValue({ description: STUCK });

    const outcome = await handlePaymentSuccess(
      "order-1",
      WEBINAR_METADATA as unknown as Record<string, string>,
      9000,
    );

    expect(outcome).toBe("amount_mismatch");
    expect(refundPayment).toHaveBeenCalledTimes(1);
    expect(markerOverwrite).not.toHaveBeenCalled();
    expect(markerSettle).not.toHaveBeenCalled();
  });
});

// A failed attempt inside the hold window changes nothing on the row.
describe("a failed attempt while the hold is still open", () => {
  it("does not store the failed attempt's gateway payment id on the PENDING row", async () => {
    paymentFindUnique.mockResolvedValue(
      pendingSeatPayment({
        gatewayPaymentId: null,
        expiresAt: new Date(Date.now() + 10 * 60_000),
        appointment: null,
      }),
    );

    await handlePaymentFailure("order-1", "card declined", "pay_failed_1");

    expect(paymentUpdateMany).not.toHaveBeenCalled();
  });
});

// The seat of a payment that failed for good is free again, so the waitlist hears.
describe("a failed attempt on a lapsed seat hold", () => {
  it("releases only the payer's held seat and tells the waitlist in the same transaction", async () => {
    paymentFindUnique.mockResolvedValue(
      pendingSeatPayment({
        expiresAt: new Date(Date.now() - 60_000),
        appointment: {
          id: APPOINTMENT,
          appointmentType: "WEBINAR",
          consultation: null,
          mentorship: null,
        },
      }),
    );
    paymentUpdateMany.mockResolvedValue({ count: 1 });
    participantUpdateMany.mockResolvedValue({ count: 1 });
    appointmentFindUnique.mockResolvedValue(null);

    await handlePaymentFailure("order-1", "card declined", "pay_failed_1");

    const [cas] = participantUpdateMany.mock.calls[0];
    expect(JSON.stringify(cas.where)).toContain(APPOINTMENT);
    expect(JSON.stringify(cas.where)).toContain('"HELD"');
    expect(cas.data).toMatchObject({ status: "CANCELLED" });
    expect(stageSeatOpenedNotices).toHaveBeenCalledExactlyOnceWith(
      txStub,
      APPOINTMENT,
      expect.any(Date),
    );
    expect(finishSeatOpenedNotices).toHaveBeenCalledTimes(1);
  });
});

// A lapsed hold whose row a new checkout re-minted since the read is left alone.
describe("a failed attempt on a lapsed hold that loses its compare-and-set", () => {
  it("gives nothing back and leaves the booking as it was", async () => {
    paymentFindUnique.mockResolvedValue(
      pendingSeatPayment({
        expiresAt: new Date(Date.now() - 60_000),
        appointment: {
          id: APPOINTMENT,
          appointmentType: "WEBINAR",
          consultation: null,
          mentorship: null,
        },
      }),
    );
    paymentUpdateMany.mockResolvedValue({ count: 0 });

    await handlePaymentFailure("order-1", "card declined", "pay_failed_1");

    expect(paymentUpdateMany).toHaveBeenCalledTimes(1);
    expect(paymentUpdateMany).toHaveBeenCalledWith(
      expect.objectContaining({ data: { paymentStatus: "FAILED" } }),
    );
    // Credits, the discount use (it starts by reading the payment by id), the
    // organisation's use and the booking cleanup all sit behind the lost write.
    expect(reverseCreditsForPayment).not.toHaveBeenCalled();
    expect(paymentFindUnique).not.toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: "pay-1" } }),
    );
    expect(bookingUtilizationFindUnique).not.toHaveBeenCalled();
    expect(appointmentFindUnique).not.toHaveBeenCalled();
    expect(notifyPaymentFailed).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// Part B — a legacy capture for a full event must not be seated past the room.
// ---------------------------------------------------------------------------
describe("a legacy capture for an event with no room left", () => {
  it("takes no seat, records why, and returns the money", async () => {
    paymentFindUnique.mockResolvedValue(
      pendingSeatPayment({ appointmentId: null }),
    );
    webinarFindUnique.mockResolvedValue(liveWebinarRow());
    getWebinarCapacity.mockReturnValue({
      max: 1,
      registered: 1,
      remaining: 0,
      isFull: true,
    });
    (validateWebhookMetadata as Mock).mockReturnValue(WEBINAR_METADATA);

    const outcome = await handlePaymentSuccess(
      "order-1",
      WEBINAR_METADATA as unknown as Record<string, string>,
      10000,
    );

    expect(outcome).toBe("captured_after_release");
    // The oversell this replaces: a seat on a full webinar, kept money, no row.
    expect(participantCreateMany).not.toHaveBeenCalled();
    expect(recordSystemErrorSafe).toHaveBeenCalledWith(
      expect.objectContaining({
        db: txStub,
        err: expect.objectContaining({
          message: "CAPTURE_CANNOT_SEAT_FULL_EVENT",
        }),
      }),
    );
    // No seat exists, so the payment is addressed by id through the booking
    // door — and the marker makes the refund re-drivable.
    expect(refundBookingPayment).toHaveBeenCalledWith(
      expect.objectContaining({ paymentId: "pay-1" }),
    );
    expect(paymentUpdate).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          description: expect.stringContaining("Auto-refund pending:"),
        }),
      }),
    );
  });

  it("a full class refuses the same way, and the gate is the canonical one", async () => {
    paymentFindUnique.mockResolvedValue(
      pendingSeatPayment({ appointmentId: null }),
    );
    classFindUnique.mockResolvedValue(liveClassRow());
    getClassCapacity.mockReturnValue({
      max: 2,
      registered: 2,
      remaining: 0,
      isFull: true,
    });
    (validateWebhookMetadata as Mock).mockReturnValue(CLASS_METADATA);

    const outcome = await handlePaymentSuccess(
      "order-1",
      CLASS_METADATA as unknown as Record<string, string>,
      10000,
    );

    expect(outcome).toBe("captured_after_release");
    expect(getClassCapacity).toHaveBeenCalledWith(
      expect.objectContaining({
        // The host does not consume a seat, and neither does the buyer whose
        // own seat is what the count is being read against.
        excludeUserIds: expect.arrayContaining(["host-1", BUYER]),
      }),
    );
    expect(participantCreateMany).not.toHaveBeenCalled();
    expect(refundBookingPayment).toHaveBeenCalledWith(
      expect.objectContaining({ paymentId: "pay-1" }),
    );
  });

  it("a buyer who already holds a live seat is not refused by their own room", async () => {
    paymentFindUnique.mockResolvedValue(
      pendingSeatPayment({ appointmentId: null }),
    );
    webinarFindUnique.mockResolvedValue(
      liveWebinarRow({
        appointment: {
          id: APPOINTMENT,
          occurrences: [{ id: "occ-1" }],
          participants: [{ userId: BUYER }],
        },
      }),
    );
    // One seat, one registrant — and that registrant is the payer, so the
    // room has no room for anyone else but is not full for them.
    getWebinarCapacity.mockReturnValue({
      max: 1,
      registered: 0,
      remaining: 1,
      isFull: false,
    });
    appointmentFindUnique.mockResolvedValue({
      ...liveWebinarAppointment(),
      // No session to name, so no booked notice is staged here.
      occurrences: [],
    });

    const outcome = await handlePaymentSuccess(
      "order-1",
      WEBINAR_METADATA as unknown as Record<string, string>,
      10000,
    );

    expect(outcome).toBe("confirmed");
    expect(participantCreateMany).toHaveBeenCalledTimes(1);
    expect(refundBookingPayment).not.toHaveBeenCalled();
  });
});

// A seat re-buy re-mints the row in place and leaves its old order on an EXPIRED tombstone.
describe("a late capture on a re-mint tombstone", () => {
  it("claims the appointment-less EXPIRED row and refunds it, seating nobody", async () => {
    paymentFindUnique.mockResolvedValue(
      pendingSeatPayment({
        id: "pay-tombstone",
        paymentIntent: "order-old",
        paymentStatus: "EXPIRED",
        appointmentId: null,
      }),
    );

    const outcome = await handlePaymentSuccess(
      "order-old",
      WEBINAR_METADATA,
      10000,
    );

    expect(outcome).toBe("captured_after_release");
    expect(paymentUpdateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: "pay-tombstone", paymentStatus: "EXPIRED" },
        data: expect.objectContaining({ paymentStatus: "SUCCEEDED" }),
      }),
    );
    expect(participantCreateMany).not.toHaveBeenCalled();
    expect(refundBookingPayment).toHaveBeenCalledWith(
      expect.objectContaining({
        paymentId: "pay-tombstone",
        amountPaise: 10000,
      }),
    );
  });
});

// Adoption trusts only the order Razorpay holds: its notes name the row, its amount and currency must match.
describe("a capture whose order was never written onto its row", () => {
  const ORDER = "order_unrecorded";
  const PRE_MINT = "premint_abc";
  const GENUINE = { id: ORDER, amount: 10000, currency: "INR", status: "paid" };
  type FindArgs = { where: { id?: string; paymentIntent?: string } };

  /** The row by id carries `intentById`; by order id it appears only once adopted. */
  function rows(intentById: string) {
    let adopted = false;
    paymentUpdateMany.mockImplementation(
      async (args: { data: { paymentIntent?: string } }) => {
        if (args.data.paymentIntent === ORDER) adopted = true;
        return { count: 1 };
      },
    );
    paymentFindUnique.mockImplementation(async ({ where }: FindArgs) => {
      if (where.id)
        return {
          paymentIntent: intentById,
          amountPaise: 10000,
          currency: "INR",
        };
      return adopted
        ? pendingSeatPayment({
            id: "0190a000-0000-7000-8000-000000000001",
            paymentIntent: ORDER,
          })
        : null;
    });
  }
  const adoptWrite = expect.objectContaining({
    data: { paymentIntent: ORDER },
  });

  it("adopts the row the fetched order names by CAS, then confirms it", async () => {
    rows(PRE_MINT);
    fetchRazorpayOrder.mockResolvedValue({
      ...GENUINE,
      notes: { familiarisePaymentId: "0190a000-0000-7000-8000-000000000001" },
    });

    const outcome = await handlePaymentSuccess(ORDER, WEBINAR_METADATA, 10000);

    expect(outcome).toBe("confirmed");
    expect(fetchRazorpayOrder).toHaveBeenCalledWith(ORDER);
    expect(paymentUpdateMany).toHaveBeenCalledWith({
      where: {
        id: "0190a000-0000-7000-8000-000000000001",
        paymentIntent: PRE_MINT,
        amountPaise: 10000,
      },
      data: { paymentIntent: ORDER },
    });
  });

  it("ignores client-forged payment notes naming another user's pre-mint row", async () => {
    rows(PRE_MINT);
    fetchRazorpayOrder.mockResolvedValue({ ...GENUINE, notes: {} });
    const forged = {
      ...WEBINAR_METADATA,
      familiarisePaymentId: "0190a000-0000-7000-8000-000000000001",
    };

    await expect(handlePaymentSuccess(ORDER, forged, 10000)).rejects.toThrow(
      "Payment record not found",
    );
    expect(paymentUpdateMany).not.toHaveBeenCalledWith(adoptWrite);
  });

  it("never adopts when the order amount differs from the row", async () => {
    rows(PRE_MINT);
    fetchRazorpayOrder.mockResolvedValue({
      ...GENUINE,
      amount: 100,
      notes: { familiarisePaymentId: "0190a000-0000-7000-8000-000000000001" },
    });

    await expect(
      handlePaymentSuccess(ORDER, WEBINAR_METADATA, 100),
    ).rejects.toThrow("Payment record not found");
    expect(paymentUpdateMany).not.toHaveBeenCalledWith(adoptWrite);
  });

  it("never adopts when the order currency differs from the row", async () => {
    rows(PRE_MINT);
    fetchRazorpayOrder.mockResolvedValue({
      ...GENUINE,
      currency: "USD",
      notes: { familiarisePaymentId: "0190a000-0000-7000-8000-000000000001" },
    });

    await expect(
      handlePaymentSuccess(ORDER, WEBINAR_METADATA, 10000),
    ).rejects.toThrow("Payment record not found");
    expect(paymentUpdateMany).not.toHaveBeenCalledWith(adoptWrite);
  });

  it("does not confirm when the adoption CAS loses the race", async () => {
    rows(PRE_MINT);
    paymentUpdateMany.mockResolvedValue({ count: 0 });
    fetchRazorpayOrder.mockResolvedValue({
      ...GENUINE,
      notes: { familiarisePaymentId: "0190a000-0000-7000-8000-000000000001" },
    });

    await expect(
      handlePaymentSuccess(ORDER, WEBINAR_METADATA, 10000),
    ).rejects.toThrow("Payment record not found");
  });

  it("never hijacks a row whose intent is a real order", async () => {
    rows("order_someone_else");
    fetchRazorpayOrder.mockResolvedValue({
      ...GENUINE,
      notes: { familiarisePaymentId: "0190a000-0000-7000-8000-000000000001" },
    });

    await expect(
      handlePaymentSuccess(ORDER, WEBINAR_METADATA, 10000),
    ).rejects.toThrow("Payment record not found");
    expect(paymentUpdateMany).not.toHaveBeenCalledWith(adoptWrite);
  });

  it("throws before the transaction when the order cannot be fetched, so the capture is retried", async () => {
    rows(PRE_MINT);
    fetchRazorpayOrder.mockRejectedValue(new Error("gateway timeout"));

    await expect(
      handlePaymentSuccess(ORDER, WEBINAR_METADATA, 10000),
    ).rejects.toThrow("gateway timeout");
    expect(paymentFindUnique).not.toHaveBeenCalled();
  });
});
