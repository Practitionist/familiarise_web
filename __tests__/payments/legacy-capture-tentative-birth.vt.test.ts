/**
 * @vitest-environment node
 */

/**
 * HOIf / #1202 — a LEGACY-shape capture (no appointmentId on the payment) must
 * leave the B2 event-state guard in charge of what becomes confirmed:
 *
 *   - CANCELLED/DRAFT event → the guard refuses, nothing is ever confirmed,
 *     and Phase 2 refunds. Before #1202 the legacy creators wrote CONFIRMED
 *     rows that committed even when the guard refused — refunded money plus
 *     live slots on a dead calendar.
 *   - Live event → the ordinary confirm machinery flips the payer's rows,
 *     exactly like the NEW flow.
 *
 * #1319 changed how the seat itself is taken. `createClass` no longer births a
 * row at all: it connects the payer to the sessions the consultant already
 * allocated, which is what `handleClassCheckout` has always done. So the
 * tentative-birth assertion below became an assertion that nothing is born.
 */

import { beforeEach, describe, expect, it, vi, type Mock } from "vitest";
vi.mock("@/lib/booking/allocation/host-time-locks", () => ({
  lockHostTimeInTx: vi.fn(async () => undefined),
}));
const withSerializableRetry = vi.hoisted(() =>
  vi.fn(async (fn: () => unknown) => fn()),
);
// The notify-me hooks are pinned by their own suites; here they stage nothing.
vi.mock("@/lib/booking/event-waitlist", () => ({
  stageSeatOpenedNotices: vi.fn(async function () {
    return { pages: [], email: null };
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
vi.mock("@sentry/nextjs", () => ({
  __esModule: true,
  captureException: (...a: unknown[]) => captureException(...a),
  captureMessage: vi.fn(),
}));

// Phase-1 tx stub — every model the legacy CLASS flow touches.
const slotCreate = vi.hoisted(() => vi.fn());
const slotUpdate = vi.hoisted(() => vi.fn().mockResolvedValue({}));
const slotUpdateMany = vi.hoisted(() =>
  vi.fn().mockResolvedValue({ count: 0 }),
);
const appointmentCreate = vi.hoisted(() => vi.fn());
let appointmentFindUniqueResult: unknown = vi.hoisted(() => null);
const appointmentFindUnique = vi.hoisted(() =>
  vi.fn(() => Promise.resolve(appointmentFindUniqueResult)),
);
const classFindUnique = vi.hoisted(() => vi.fn());
const classUpdateMany = vi.hoisted(() =>
  vi.fn().mockResolvedValue({ count: 1 }),
);
const occurrenceFindMany = vi.hoisted(() => vi.fn().mockResolvedValue([]));
const participantCreateMany = vi.hoisted(() =>
  vi.fn().mockResolvedValue({ count: 1 }),
);
const participantUpdateMany = vi.hoisted(() =>
  vi.fn().mockResolvedValue({ count: 1 }),
);
const paymentFindUnique = vi.hoisted(() => vi.fn());
// #1439 — the confirmation stamp is a CAS, so the tx writer is updateMany
// and a count of 1 means this capture won the PENDING row.
const paymentUpdateMany = vi.hoisted(() =>
  vi.fn().mockResolvedValue({ count: 1 }),
);
const subscriptionFindUnique = vi.hoisted(() => vi.fn());
const subscriptionUpdateMany = vi.hoisted(() =>
  vi.fn().mockResolvedValue({ count: 0 }),
);
const historyCreate = vi.hoisted(() => vi.fn().mockResolvedValue({}));
const txStub = await vi.hoisted(async () => ({
  $executeRaw: vi.fn(async () => 0),
  // The capture lock's setting read and the seat confirmation's locked read of the buyer's row: not erased.
  $queryRaw: vi.fn(async () => [{ prior: "0", erasedAt: null }]),
  payment: {
    findUnique: paymentFindUnique,
    // The appointmentId link is still a plain update — only STATUS rides a CAS.
    update: vi.fn().mockResolvedValue({}),
    updateMany: paymentUpdateMany,
    count: vi.fn().mockResolvedValue(1),
  },
  appointmentOccurrence: {
    create: slotCreate,
    update: slotUpdate,
    updateMany: slotUpdateMany,
    // A subscription placeholder holds no occurrence, so the #827 recheck
    // reads an empty run.
    findMany: occurrenceFindMany,
  },
  consultationPlan: {
    findUnique: vi.fn().mockResolvedValue({
      expertProfileId: "expert-1",
      expertProfile: { userId: "consultant-1" },
    }),
  },
  // The capture recheck reads whether the payer is an expert too.
  expertProfile: { findUnique: vi.fn().mockResolvedValue(null) },
  // A gateway capture's own card leg: the seat is the buyer's, not an org's.
  paymentLeg: { findMany: vi.fn().mockResolvedValue([{ source: "CARD" }]) },
  // #1319 A9 — the creators shadow-write participant rows in the same tx.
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
    // The capture's read of the seat's sold sessions: no seat row here.
    findFirst: vi.fn().mockResolvedValue(null),
  },
  appointment: {
    create: appointmentCreate,
    findUnique: appointmentFindUnique,
    // The seat capture reads the buyer's calendar: free.
    findMany: vi.fn().mockResolvedValue([]),
  },
  class: { findUnique: classFindUnique, updateMany: classUpdateMany },
  // #1583 A-P0-01 — the subscription confirm arm and its history row.
  mentorship: {
    findUnique: subscriptionFindUnique,
    updateMany: subscriptionUpdateMany,
  },
  chatChannelDirtyMark: { createMany: vi.fn() },
  bookingStatusHistory: { createMany: vi.fn(), create: historyCreate },
}));

vi.mock("../../lib/payments/ledger/unapplied-receipts", () => ({
  postUnappliedReceipt: vi.fn(),
  releaseUnappliedReceipt: vi.fn(),
}));
vi.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: {
    $transaction: async (fn: (tx: unknown) => unknown) => fn(txStub),
    payment: {
      update: vi.fn().mockResolvedValue({}),
      findUnique: vi.fn().mockResolvedValue(undefined),
    },
    appointment: { findUnique: vi.fn().mockResolvedValue(null) },
    // B4 pre-check reads these on the BASE client before the mutex.
    class: {
      findUnique: vi.fn().mockResolvedValue(null),
      updateMany: vi.fn().mockResolvedValue({ count: 1 }),
    },
    webinar: {
      findUnique: vi.fn().mockResolvedValue(null),
      updateMany: vi.fn().mockResolvedValue({ count: 1 }),
    },
  },
}));

const refundPayment = vi.hoisted(() =>
  vi.fn().mockResolvedValue({ id: "rfnd" }),
);
vi.mock("../../lib/payments/operations/refund", () => ({
  __esModule: true,
  refundPayment: (...a: unknown[]) => refundPayment(...a),
}));
vi.mock("../../lib/payments/payouts", () => ({
  __esModule: true,
  createEarningsFromPayment: vi.fn(),
  planEarningsForPayment: vi.fn(async () => null),
  resolvePaymentForEarnings: vi.fn(async () => null),
}));
vi.mock("../../lib/email", () => ({
  renderPaymentSuccessEmail: undefined,
  __esModule: true,
  sendPaymentSuccessEmail: vi.fn(),
  sendPaymentFailedEmail: vi.fn(),
  stageRenderFailure: vi.fn(),
}));
vi.mock("../../lib/novu", () => ({
  __esModule: true,
  notifyPaymentSuccess: vi.fn(),
  notifyPaymentFailed: vi.fn(),
  notifyAppointmentBooked: vi.fn(),
}));
vi.mock("../../lib/referrals/service", () => ({
  __esModule: true,
}));
vi.mock("../../lib/stream-logger", () => ({
  __esModule: true,
  streamLogger: { info: vi.fn(), error: vi.fn() },
}));
vi.mock("../../lib/enterprise/system-events", () => {
  return {
    __esModule: true,
    recordSystemError: () => Promise.resolve(),
    recordSystemErrorSafe: () => Promise.resolve(),
  };
});
vi.mock("../../schemas/webhooks/metadata", () => ({
  __esModule: true,
  normalizeLegacySlotKeys: (m: unknown) => m,
  validateWebhookMetadata: vi.fn(),
}));
// #1846 — the legacy event creators now replay the checkout capacity gate, and
// the gate requires a real reading. A bare `jest.fn()` here reads as "no
// reading", which the production code must NOT treat as "room available" — so
// these answer with a room that has space, the way a live roster does.
vi.mock("../../lib/events/capacity", () => ({
  __esModule: true,
  getWebinarCapacity: vi.fn(function () {
    return {
      isFull: false,
      registered: 1,
      max: 10,
    };
  }),
  getClassCapacity: vi.fn(function () {
    return { isFull: false, registered: 1, max: 10 };
  }),
}));

import {
  handlePaymentSuccess,
  RecoveryAlreadyDoneError,
} from "../../lib/payments/webhooks/handlers";
import { LegacyHostTimeHeldError } from "../../lib/payments/webhooks/legacy-appointment-creation";
import { lockHostTimeInTx } from "../../lib/booking/allocation/host-time-locks";
import { validateWebhookMetadata } from "../../schemas/webhooks/metadata";

import prisma from "../../lib/prisma";

const timeLock = lockHostTimeInTx as Mock;

const VALID_METADATA = {
  appointmentType: "CLASS",
  userId: "user-1",
  planId: "plan-1",
  eventId: "class-1",
};

function makeCancelledClass() {
  return {
    id: "class-1",
    status: "CANCELLED",
    schedulingPeriodStartsAt: new Date("2026-01-01"),
    schedulingPeriodEndsAt: new Date("2026-03-01"),
    classPlan: {
      id: "plan-1",
      pricePaise: 10000,
      totalSessions: 2,
      lateJoinUntilSession: null,
      expertProfile: { userId: "consultant-1" },
    },
    // #1554 — a class is ONE wrapper whose occurrences are its sittings;
    // the payer is seated on the wrapper.
    appointment: {
      id: "session-appt-1",
      occurrences: [{ id: "slot-1" }, { id: "slot-2" }],
    },
  };
}

/** A class still on sale: both sessions are ahead. */
function sessionsAhead() {
  const day = 24 * 3_600_000;
  occurrenceFindMany.mockResolvedValue(
    [1, 2].map((ordinal) => ({
      ordinal,
      startsAt: new Date(Date.now() + ordinal * day),
      endsAt: new Date(Date.now() + ordinal * day + 3_600_000),
      completionStatus: "PENDING",
    })),
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  occurrenceFindMany.mockResolvedValue([]);
  slotUpdate.mockResolvedValue({});
  slotUpdateMany.mockResolvedValue({ count: 0 });
  classUpdateMany.mockResolvedValue({ count: 1 });
  paymentFindUnique.mockResolvedValue({
    id: "pay1",
    paymentIntent: "order1",
    amountPaise: 10000,
    paymentStatus: "PENDING",
    userId: "user-1",
    currency: "INR",
    appointmentId: null, // LEGACY shape
    // `createAppointmentFromWebhook` reads the buyer off `payment.user.id`,
    // not off the metadata — the mock omitted it and nothing asserted on it.
    user: {
      id: "user-1",
      email: "b@x.com",
      name: "Buyer",
      learnerProfile: { id: "consultee-profile-1" },
    },
  });
  (validateWebhookMetadata as Mock).mockReturnValue(VALID_METADATA);
});

describe("HOIf/#1202 — legacy capture births tentative slots, guard decides", () => {
  it("takes the seat by joining existing sessions, minting nothing", async () => {
    classFindUnique.mockResolvedValue(makeCancelledClass());
    classUpdateMany.mockResolvedValue({ count: 0 }); // CAS refuses CANCELLED
    appointmentFindUniqueResult = {
      id: "session-appt-1",
      class: { id: "class-1", status: "CANCELLED" },
      consultation: null,
      mentorship: null,
      webinar: null,
      occurrences: [],
    };

    await handlePaymentSuccess(
      "order1",
      VALID_METADATA as unknown as Record<string, string>,
      10000,
    );

    // #1319 — no phantom Appointment (which the product reads as an extra
    // class session) and no per-buyer slot row.
    expect(appointmentCreate).not.toHaveBeenCalled();
    expect(slotCreate).not.toHaveBeenCalled();

    // #1554 — the payer is seated on the existing session's appointment; no
    // occurrence row is touched, the roster is AppointmentParticipant.
    expect(slotUpdate).not.toHaveBeenCalled();
    expect(participantCreateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: [
          expect.objectContaining({
            appointmentId: "session-appt-1",
            userId: "user-1",
            role: "LEARNER",
          }),
        ],
        skipDuplicates: true,
      }),
    );
  });

  it("refuses a CANCELLED class: no confirmed flip, refund instead", async () => {
    classFindUnique.mockResolvedValue(makeCancelledClass());
    classUpdateMany.mockResolvedValue({ count: 0 }); // CAS misses → terminal

    await handlePaymentSuccess(
      "order1",
      VALID_METADATA as unknown as Record<string, string>,
      10000,
    );

    // No confirmed flip anywhere.
    expect(slotUpdateMany).not.toHaveBeenCalledWith(
      expect.objectContaining({ data: { isTentative: false } }),
    );
    // Phase 2 refunded the dead-booking capture.
    expect(refundPayment).toHaveBeenCalledWith(
      expect.objectContaining({ paymentId: "pay1", initiatedByUserId: null }),
    );
    // The seat row commits with the transaction even when the guard refuses,
    // so it must be born HELD: a CONFIRMED row would outlive the refund as a
    // paid-looking seat on a dead class.
    expect(participantCreateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: [expect.objectContaining({ userId: "user-1", status: "HELD" })],
      }),
    );
    expect(participantUpdateMany).not.toHaveBeenCalledWith(
      expect.objectContaining({ data: { status: "CONFIRMED" } }),
    );
  });

  it("confirms the payer's rows when the class is LIVE", async () => {
    classFindUnique.mockResolvedValue(makeCancelledClass());
    // Overwrite status to SCHEDULED for the fresh read after a successful CAS.
    classFindUnique.mockImplementation(async (args: unknown) => {
      const where = (args ?? {}) as { id?: string };
      return {
        ...makeCancelledClass(),
        status: "SCHEDULED",
        id: where.id ?? "class-1",
      };
    });
    classUpdateMany.mockResolvedValue({ count: 1 }); // CAS succeeds
    sessionsAhead();
    appointmentFindUniqueResult = {
      id: "session-appt-1",
      class: { id: "class-1", status: "SCHEDULED" },
      consultation: null,
      mentorship: null,
      webinar: null,
      occurrences: [],
    };

    await handlePaymentSuccess(
      "order1",
      VALID_METADATA as unknown as Record<string, string>,
      10000,
    );

    // The confirm machinery flipped the payer's seat (#1554: the shared class
    // occurrences are the consultant's allocation and are never flipped here).
    // #1846 SM-B9 — the capture's HELD scope is the first AND arm.
    expect(participantUpdateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          AND: expect.arrayContaining([
            expect.objectContaining({ userId: "user-1", status: "HELD" }),
          ]),
        },
        data: { status: "CONFIRMED" },
      }),
    );
    expect(slotUpdateMany).not.toHaveBeenCalledWith(
      expect.objectContaining({ data: { isTentative: false } }),
    );
    expect(refundPayment).not.toHaveBeenCalled();
  });
});

// #1583 A-P0-01 — a capture that lands on a subscription the sweep has already
// REJECTED or EXPIRED is money for a booking nobody will deliver. The old arm
// flagged only CANCELLED, so those two captures confirmed a dead request and
// nobody refunded. PENDING stays the normal pre-allocation state and moves
// nothing.
describe("#1583 A-P0-01 — capture after a terminal subscription state", () => {
  const SUB_METADATA = {
    appointmentType: "MENTORSHIP",
    userId: "user-1",
    planId: "plan-1",
    mentorshipId: "sub-1",
    schedulingPeriodStartsAt: "2026-10-01T00:00:00.000Z",
    schedulingPeriodEndsAt: "2026-11-01T00:00:00.000Z",
  };

  beforeEach(() => {
    paymentFindUnique.mockResolvedValue({
      id: "pay1",
      paymentIntent: "order1",
      amountPaise: 10000,
      paymentStatus: "PENDING",
      userId: "user-1",
      currency: "INR",
      appointmentId: "appt-sub-1",
      user: {
        id: "user-1",
        email: "b@x.com",
        name: "Buyer",
        learnerProfile: { id: "consultee-profile-1" },
      },
    });
    appointmentFindUniqueResult = {
      id: "appt-sub-1",
      mentorship: { id: "sub-1" },
      consultation: null,
      webinar: null,
      class: null,
      occurrences: [],
    };
    (validateWebhookMetadata as Mock).mockReturnValue(SUB_METADATA);
  });

  it.each(["REJECTED", "EXPIRED"])(
    "a fresh %s subscription is flagged and Phase 2 refunds it",
    async (status) => {
      subscriptionFindUnique.mockResolvedValue({ status });

      await handlePaymentSuccess(
        "order1",
        SUB_METADATA as unknown as Record<string, string>,
        10000,
      );

      expect(subscriptionUpdateMany).not.toHaveBeenCalled();
      expect(refundPayment).toHaveBeenCalledWith(
        expect.objectContaining({
          paymentId: "pay1",
          reason: "capture after cancellation",
        }),
      );
    },
  );

  it("a fresh PENDING subscription writes nothing and is not refunded", async () => {
    subscriptionFindUnique.mockResolvedValue({ status: "PENDING" });

    await handlePaymentSuccess(
      "order1",
      SUB_METADATA as unknown as Record<string, string>,
      10000,
    );

    expect(subscriptionUpdateMany).not.toHaveBeenCalled();
    expect(historyCreate).not.toHaveBeenCalled();
    expect(refundPayment).not.toHaveBeenCalled();
  });
});

// #1440 — the admin recovery route calls the confirmation pipeline with
// `recover: true`: a SUCCEEDED row with no appointment skips the idempotency
// short-circuit and builds the booking; the link write's CAS is the guard.
describe("#1440 — recovery of a SUCCEEDED, unlinked payment", () => {
  function liveClass() {
    classFindUnique.mockImplementation(async (args: unknown) => {
      const where = (args ?? {}) as { id?: string };
      return {
        ...makeCancelledClass(),
        status: "SCHEDULED",
        id: where.id ?? "class-1",
      };
    });
    classUpdateMany.mockResolvedValue({ count: 1 });
    sessionsAhead();
    appointmentFindUniqueResult = {
      id: "session-appt-1",
      class: { id: "class-1", status: "SCHEDULED" },
      consultation: null,
      mentorship: null,
      webinar: null,
      occurrences: [],
    };
  }

  it("builds one appointment across two recover calls: the second loses the link CAS", async () => {
    liveClass();
    paymentFindUnique.mockResolvedValue({
      id: "pay1",
      paymentIntent: "order1",
      amountPaise: 10000,
      paymentStatus: "SUCCEEDED",
      userId: "user-1",
      currency: "INR",
      appointmentId: null,
      user: {
        id: "user-1",
        email: "b@x.com",
        name: "Buyer",
        learnerProfile: { id: "consultee-profile-1" },
      },
    });
    // The only Payment write a recovery makes is the link CAS: the first
    // matches, the second finds the row already linked.
    paymentUpdateMany
      .mockResolvedValueOnce({ count: 1 })
      .mockResolvedValueOnce({ count: 0 });
    const metadata = VALID_METADATA as unknown as Record<string, string>;

    const first = await handlePaymentSuccess(
      "order1",
      metadata,
      undefined,
      undefined,
      { recover: true },
    );
    await expect(
      handlePaymentSuccess("order1", metadata, undefined, undefined, {
        recover: true,
      }),
    ).rejects.toBeInstanceOf(RecoveryAlreadyDoneError);

    expect(first).toBe("confirmed");
    expect(paymentUpdateMany).toHaveBeenCalledTimes(2);
    expect(paymentUpdateMany.mock.calls[0][0].where).toEqual({
      id: "pay1",
      paymentStatus: "SUCCEEDED",
      appointmentId: null,
    });
    // One confirm flip: the loser threw before its seat could be confirmed,
    // and its transaction rolls back with it.
    const confirmFlips = (
      participantUpdateMany.mock.calls as [{ data?: { status?: string } }][]
    ).filter(
      ([arg]: [{ data?: { status?: string } }]) =>
        arg.data?.status === "CONFIRMED",
    );
    expect(confirmFlips).toHaveLength(1);
  });

  it("leaves a SUCCEEDED row that already has an appointment untouched", async () => {
    liveClass();
    paymentFindUnique.mockResolvedValue({
      id: "pay1",
      paymentIntent: "order1",
      amountPaise: 10000,
      paymentStatus: "SUCCEEDED",
      userId: "user-1",
      currency: "INR",
      appointmentId: "appt-linked",
      user: { id: "user-1", email: "b@x.com", name: "Buyer" },
    });

    const outcome = await handlePaymentSuccess(
      "order1",
      VALID_METADATA as unknown as Record<string, string>,
      undefined,
      undefined,
      { recover: true },
    );

    expect(outcome).toBeNull();
    expect(paymentUpdateMany).not.toHaveBeenCalled();
    expect(participantCreateMany).not.toHaveBeenCalled();
  });
});

// A 1:1 created from the notes takes checkout's time locks; a time another booking is writing is a clash.
describe("a legacy 1:1 capture at a time another booking is writing", () => {
  it("keeps the captured payment, books nothing and refunds it", async () => {
    const CONSULTATION = {
      appointmentType: "CONSULTATION",
      userId: "user-1",
      planId: "plan-1",
      startsAt: "2026-12-24T10:00:00.000Z",
      endsAt: "2026-12-24T11:00:00.000Z",
    };
    (validateWebhookMetadata as Mock).mockReturnValue(CONSULTATION);
    (prisma.payment.findUnique as Mock).mockResolvedValue({
      id: "pay1",
      paymentStatus: "PENDING",
      amountPaise: 10000,
    });
    timeLock.mockRejectedValueOnce(
      new LegacyHostTimeHeldError(new Date(CONSULTATION.startsAt)),
    );

    expect(
      await handlePaymentSuccess("order1", CONSULTATION, 10000),
    ).toBeNull();

    expect(appointmentCreate).not.toHaveBeenCalled();
    expect(paymentUpdateMany).toHaveBeenLastCalledWith({
      where: { id: "pay1", paymentStatus: "PENDING" },
      data: expect.objectContaining({
        paymentStatus: "SUCCEEDED",
        description: expect.stringMatching(/^Auto-refund pending: /),
      }),
    });
    expect(refundPayment).toHaveBeenCalledWith(
      expect.objectContaining({ paymentId: "pay1", initiatedByUserId: null }),
    );
  });
});
