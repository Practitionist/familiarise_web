/**
 * @vitest-environment node
 */

/**
 * A ban ends a plan at the expert-side cancel quote: every undelivered session
 * refunds in full, a delivered one keeps its earnings, whoever was banned, and
 * a live plan is collected whether or not a session is placed ahead. A banned
 * learner's class or webinar seat is refunded the same way, from its ledger.
 */
import { beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import { unmoved } from "../fixtures/scheduled-starts";
import { PLATFORM_DEFAULT_TERMS } from "@/lib/payments/operations/cancellation-policy";
import { STAFF_CANCEL_REFUND_REASON } from "@/lib/payments/operations/refund-cause";

type Where = Record<string, unknown> & {
  appointment?: { occurrences?: unknown };
};
type Marker = { paymentId: string; amountPaise: number | null; key: string };

/** Bookings whose freed time was announced to waiting learners. */
const mockFreed = vi.hoisted(() => vi.fn(async (..._args: unknown[]) => null));
vi.mock("../../lib/booking/backup-interest", () => ({
  stageNoticesForAppointmentHolds: mockFreed,
}));
const mockUserFindUnique = vi.hoisted(() => vi.fn());
const mockMentorshipFindMany = vi.hoisted(() =>
  vi.fn(async (_args: { where: Where }): Promise<{ id: string }[]> => []),
);
const mockConsultationFindMany = vi.hoisted(() =>
  vi.fn(async (_args: { where: Where }): Promise<{ id: string }[]> => []),
);
const mockContext = vi.hoisted(() => vi.fn());
const mockStampOwedOrHeld = vi.hoisted(() =>
  vi.fn(async (_tx: unknown, _marker: Marker) => null),
);
const mockDrive = vi.hoisted(() => vi.fn());
const mockStampTranches = vi.hoisted(() =>
  vi.fn(async (..._args: unknown[]) => 0),
);
const mockTransitionMentorship = vi.hoisted(() =>
  vi.fn(async (..._args: unknown[]) => {}),
);
const mockTransitionConsultation = vi.hoisted(() =>
  vi.fn(async (..._args: unknown[]) => {}),
);
const mockTransitionWebinar = vi.hoisted(() =>
  vi.fn(async (..._args: unknown[]) => {}),
);
const mockHostedWebinars = vi.hoisted(() =>
  vi.fn(async (): Promise<{ id: string }[]> => []),
);
/** Bookings the ban's search for the host's extra sessions finds. */
const mockHostedExtras = vi.hoisted(() =>
  vi.fn(
    async (_args: { where: Where }): Promise<Record<string, unknown>[]> => [],
  ),
);
const mockCancelExtra = vi.hoisted(() =>
  vi.fn(async (..._args: unknown[]) => {}),
);
const mockTransaction = vi.hoisted(() =>
  vi.fn(async (fn: (tx: unknown) => unknown, _options?: unknown) => fn(mockTx)),
);

const mockPlanNow = vi.hoisted(() => vi.fn());
const mockSessionsLeft = vi.hoisted(() =>
  vi.fn(async (_args: { where: Record<string, unknown> }) => mockSeat.upcoming),
);
/** The banned learner's seat on a class or webinar, as the removal reads it. */
const mockSeat = vi.hoisted(() => ({
  events: [] as { webinarId: string | null; classId: string | null }[],
  upcoming: 0,
  /** The cancelled booking has a free extra session ahead. */
  extraAhead: false,
  amount: 800_000,
  /** The seat's price before credits and discounts. */
  listPaise: 800_000,
  paymentIntent: "order_seat",
  totalSessions: 8 as number | null,
  sessionsPurchased: 8 as number | null,
  occurrences: [] as Record<string, unknown>[],
}));
const mockTx = vi.hoisted(() => ({
  // The share's lock on the payment row.
  $queryRaw: vi.fn(async () => []),
  appointmentOccurrence: {
    updateMany: vi.fn(async function () {
      return { count: 0 };
    }),
    findMany: vi.fn(async () => mockSeat.occurrences),
  },
  // The released seat's row, read with every seat the share sizes.
  appointmentParticipant: {
    findMany: vi.fn(
      async ({
        where,
      }: {
        where: { appointmentId: { in: string[] }; userId: { in: string[] } };
      }) => [
        {
          appointmentId: where.appointmentId.in[0],
          userId: where.userId.in[0],
          createdAt: new Date(0),
          holdStartedAt: null,
          sessionsPurchased: mockSeat.sessionsPurchased,
          // The last of the class's sessions, the ones a seat bought late was sold.
          sessionsSold: Array.from(
            { length: mockSeat.sessionsPurchased ?? 0 },
            (_, i) =>
              (mockSeat.totalSessions ?? 0) -
              (mockSeat.sessionsPurchased ?? 0) +
              i +
              1,
          ),
        },
      ],
    ),
  },
  // No dispute on the payment.
  dispute: { findMany: vi.fn(async () => []) },
  appointment: {
    findMany: vi.fn(async ({ where }: { where: Record<string, unknown> }) =>
      // The class has no extra session ahead.
      "extraOfAppointmentId" in where
        ? []
        : [
            {
              id: "appt-1",
              class:
                mockSeat.totalSessions === null
                  ? null
                  : { classPlan: { totalSessions: mockSeat.totalSessions } },
            },
          ],
    ),
  },
  payment: {
    // Answers the lookup's own filter, as the database would.
    findFirst: vi.fn(
      async ({ where }: { where: { amountPaise?: { gt: number } } }) =>
        where.amountPaise && mockSeat.amount <= where.amountPaise.gt
          ? null
          : {
              id: "pay-seat",
              amountPaise: mockSeat.amount,
              originalAmountPaise: mockSeat.listPaise,
              paymentIntent: mockSeat.paymentIntent,
              createdAt: new Date(0),
              refunds: [],
              disputes: [],
            },
    ),
    // No owed refund on the payment for the seat's sessions.
    findMany: vi.fn(async () => [
      { id: "pay-seat", refundOwedKey: null, refundOwedPaise: null },
    ]),
  },
  refund: { findMany: vi.fn(async () => []) },
  mentorship: { findUnique: (...a: unknown[]) => mockPlanNow(...a) },
  referralCreditUsage: {
    aggregate: vi.fn(async function () {
      return { _sum: { amountPaise: 0 } };
    }),
  },
  // No held top-up on the payment for the seat's share to settle.
  systemEvent: { findMany: vi.fn(async () => []) },
}));

const ENGAGEMENT = vi.hoisted(() => ({
  requestedBy: { user: { id: "learner-user", name: "Ada" } },
  appointment: {
    id: "appt-1",
    appointmentType: "MENTORSHIP",
    organizationId: null,
    payments: [
      {
        id: "pay-1",
        amountPaise: 3_600_000,
        paymentStatus: "SUCCEEDED",
        deletedAt: null,
      },
    ],
  },
}));
const PLAN_ROW = vi.hoisted(() => ({
  title: "Plan",
  expertProfile: { user: { id: "expert-user", name: "Dr Who" } },
}));

vi.mock("@sentry/nextjs", () => ({
  captureException: vi.fn(),
  captureMessage: vi.fn(),
}));
vi.mock("@/lib/prisma", () => ({
  __esModule: true,
  ALLOCATION_TX_MAX_WAIT_MS: 8_000,
  ALLOCATION_TX_TIMEOUT_MS: 30_000,
  default: {
    user: { findUnique: (...a: unknown[]) => mockUserFindUnique(...a) },
    mentorship: {
      findMany: (a: { where: Where }) => mockMentorshipFindMany(a),
      findUnique: async () => ({ ...ENGAGEMENT, mentorshipPlan: PLAN_ROW }),
    },
    consultation: {
      findMany: (a: { where: Where }) => mockConsultationFindMany(a),
      findUnique: async () => ({ ...ENGAGEMENT, consultationPlan: PLAN_ROW }),
    },
    webinar: { findMany: () => mockHostedWebinars() },
    class: { findMany: async () => [] },
    appointmentOccurrence: {
      findMany: async () =>
        mockSeat.events.map((appointment) => ({ appointment })),
      count: (args: { where: Record<string, unknown> }) =>
        mockSessionsLeft(args),
    },
    appointment: {
      // Asked with a parent, it is the search for that booking's extras ahead.
      findFirst: async ({ where }: { where: Where }) =>
        "extraOfAppointmentId" in where && !mockSeat.extraAhead
          ? null
          : { id: "appt-1" },
      findMany: (a: { where: Where }) => mockHostedExtras(a),
    },
    $transaction: (fn: (tx: unknown) => unknown, options?: unknown) =>
      mockTransaction(fn, options),
  },
}));
vi.mock("@/lib/booking/transitions", async () => ({
  ...(await vi.importActual<typeof import("@/lib/booking/transitions")>(
    "@/lib/booking/transitions",
  )),
  transitionMentorshipRequest: (...a: unknown[]) =>
    mockTransitionMentorship(...a),
  transitionConsultationRequest: (...a: unknown[]) =>
    mockTransitionConsultation(...a),
  transitionWebinarEvent: (...a: unknown[]) => mockTransitionWebinar(...a),
  transitionOccurrenceCompletion: vi.fn(async () => 0),
}));
vi.mock("@/lib/booking/extra-session-doors", () => ({
  cancelExtraSession: (...a: unknown[]) => mockCancelExtra(...a),
}));
vi.mock("@/lib/booking/extra-session-parent", () => ({
  readExtraParent: async (appointmentId: string) => ({ appointmentId }),
}));
vi.mock("@/lib/booking/cancellation-scope", () => ({
  resolveBookingRefundContext: (...a: unknown[]) => mockContext(...a),
}));
vi.mock("@/lib/booking/mentorship-cycle", () => ({
  stampTranchesOnCancel: (...a: unknown[]) => mockStampTranches(...a),
}));
vi.mock("@/lib/booking/reschedule-decline", () => ({
  declineOpenReschedules: vi.fn(async () => {}),
}));
vi.mock("@/lib/booking/participants", () => ({
  PAID_PARTICIPANT_STATUSES: undefined,
  liveParticipant: () => ({}),
  releaseParticipant: vi.fn(async () => 1),
}));
vi.mock("@/lib/collaborators/recipients", () => ({
  collaboratorUserIdsForEvent: vi.fn(async () => []),
}));
vi.mock("@/utils/appointmentlock", () => ({
  withAppointmentLock: (_id: string, fn: () => unknown) => fn(),
  withEventCheckoutLock: (_key: unknown, fn: () => unknown) => fn(),
}));
vi.mock("@/lib/novu", () => ({
  notifyAppointmentCancelled: vi.fn(async () => []),
}));
vi.mock("@/lib/email", () => ({
  EMAIL_BUDGET_MS: { JOB: 1 },
  sendAppointmentCancelledEmail: vi.fn(async () => {}),
}));
vi.mock("@/lib/payments/operations/refund-owed", () => ({
  driveRefundOwed: (...a: unknown[]) => mockDrive(...a),
  stampOwedOrHeld: (tx: unknown, marker: Marker) =>
    mockStampOwedOrHeld(tx, marker),
  opsHeldMarkerMessage: () => null,
  recordRefundNeedsSupport: vi.fn(async () => {}),
}));
vi.mock("@/lib/payments/operations/refund", () => ({
  isModelledRefundRefusal: () => false,
  RefundValidationError: class extends Error {},
}));
vi.mock("@/lib/payments/operations/booking-refund", () => ({
  refundBookingPayment: vi.fn(),
}));
vi.mock("@/lib/enterprise/system-events", () => ({
  recordSystemErrorSafe: vi.fn(async () => {}),
  recordSystemEvent: vi.fn(async () => {}),
}));
vi.mock("@/lib/observability/report", () => ({
  reportSentryError: vi.fn(),
}));

import { cancelFutureEngagementsForUser } from "@/lib/moderation/cancel-user-engagements";
import { IllegalTransitionError } from "@/lib/enterprise/transitions";
import { recordSystemEvent } from "@/lib/enterprise/system-events";
import { matchesWhere } from "../fixtures/mem-db";

const HOUR = 3_600_000;
const NOW = Date.now();
/** ₹36,000 for 24 sessions: ₹1,500 a session. */
const PLAN_PAISE = 3_600_000;
/** What the payment under test can still give back. */
let balancePaise = PLAN_PAISE;

/** The plan as the refund context reads it; sessions placed ahead start within the hour. */
function planContext(opts: {
  delivered: number;
  placedAhead: number;
  sessionsRefunded?: number;
  windowState?: "BEFORE" | "IN_PROGRESS" | "DELIVERED";
}) {
  const sessionsRefunded = opts.sessionsRefunded ?? 0;
  balancePaise = PLAN_PAISE - sessionsRefunded * 150_000;
  return {
    paidPayment: {
      id: "pay-1",
      amountPaise: PLAN_PAISE,
      paymentIntent: "order_1",
      listPricePaise: PLAN_PAISE,
      refundablePaise: balancePaise,
      goodwillPaise: 0,
    },
    policy: PLATFORM_DEFAULT_TERMS,
    hoursUntilNextSession: opts.placedAhead > 0 ? 1 : null,
    sessionsCompleted: opts.delivered,
    sessionsRemaining: opts.placedAhead,
    sessionsTotal: 24,
    sessionsRefunded,
    scheduledStarts: unmoved(
      ...Array.from(
        { length: opts.placedAhead },
        (_, i) => NOW + (i + 1) * HOUR,
      ),
    ),
    quotedAtMs: NOW,
    alreadyRefundedPaise: 0,
    removedShortPaise: 0,
    slotsTotal: opts.delivered + opts.placedAhead,
    confirmedSlotsTotal: opts.delivered + opts.placedAhead,
    windowState: opts.windowState ?? "BEFORE",
  };
}

const ban = (userId: string) =>
  cancelFutureEngagementsForUser(userId, { initiatedByUserId: "admin-1" });

const expertIsBanned = () =>
  mockUserFindUnique.mockResolvedValue({
    learnerProfileId: null,
    expertProfileId: "expert-profile",
    learnerProfile: null,
    expertProfile: { id: "expert-profile" },
  });

beforeEach(() => {
  vi.clearAllMocks();
  mockSeat.events = [];
  mockSeat.extraAhead = false;
  mockMentorshipFindMany.mockResolvedValue([{ id: "sub-1" }]);
  mockConsultationFindMany.mockResolvedValue([]);
  // The front door refunds the stamped amount; a null amount is the whole balance.
  mockDrive.mockImplementation(async function (marker: Marker) {
    return {
      kind: "refunded",
      refund: {
        refundId: "r-1",
        amountRefundedPaise: marker.amountPaise ?? balancePaise,
      },
    };
  });
});

describe("a ban refunds a plan for what was not delivered", () => {
  it("expert banned with 8 of 24 delivered: ₹24,000 back, and the kept tranches start their hold", async () => {
    expertIsBanned();
    mockContext.mockResolvedValue(
      planContext({ delivered: 8, placedAhead: 2 }),
    );

    const summary = await ban("expert-user");

    expect(mockStampOwedOrHeld).toHaveBeenCalledWith(mockTx, {
      paymentId: "pay-1",
      amountPaise: 2_400_000,
      key: "moderation:appt-1:pay-1",
      reason: STAFF_CANCEL_REFUND_REASON.MODERATION,
    });
    expect(summary.refundedPaise).toBe(2_400_000);
    // Nobody is invited to book a banned expert's freed time.
    expect(mockFreed).not.toHaveBeenCalled();
    expect(mockStampTranches).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ paymentId: "pay-1" }),
    );
    // The quote is read on the cancel's own transaction, before the sessions are released.
    expect(mockContext).toHaveBeenCalledWith(
      { appointmentId: "appt-1", mentorshipId: "sub-1" },
      undefined,
      mockTx,
    );
  });

  it("learner banned, same plan: the same ₹24,000", async () => {
    mockUserFindUnique.mockResolvedValue({
      learnerProfileId: "learner-profile",
      expertProfileId: null,
      learnerProfile: { id: "learner-profile" },
      expertProfile: null,
    });
    mockContext.mockResolvedValue(
      planContext({ delivered: 8, placedAhead: 2 }),
    );

    const summary = await ban("learner-user");

    expect(mockMentorshipFindMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ requestedById: "learner-profile" }),
      }),
    );
    expect(summary.refundedPaise).toBe(2_400_000);
    // The expert's time is free again, so learners waiting on it hear.
    expect(mockFreed).toHaveBeenCalledExactlyOnceWith(mockTx, "appt-1", {
      includeConfirmed: true,
    });
  });

  it("learner banned: the bell stays required for both parties, the email only for the learner", async () => {
    mockUserFindUnique.mockResolvedValue({
      learnerProfileId: "learner-profile",
      expertProfileId: null,
      learnerProfile: { id: "learner-profile" },
      expertProfile: null,
    });
    mockContext.mockResolvedValue(
      planContext({ delivered: 8, placedAhead: 2 }),
    );
    const { notifyAppointmentCancelled } =
      (await import("@/lib/novu")) as unknown as {
        notifyAppointmentCancelled: Mock;
      };
    const { sendAppointmentCancelledEmail } =
      (await import("@/lib/email")) as unknown as {
        sendAppointmentCancelledEmail: Mock;
      };

    await ban("learner-user");

    const [bellRecipients, , bellOpts] =
      notifyAppointmentCancelled.mock.calls[0];
    expect(bellOpts).toEqual({
      required: { kind: "CANCELLED_BY_STAFF", recipients: bellRecipients },
    });
    const [emailArgs] = sendAppointmentCancelledEmail.mock.calls[0];
    expect(emailArgs.userIds).toEqual(bellRecipients);
    expect(emailArgs.requiredFor).toBeUndefined();
    expect(emailArgs.attendeeUserIds).toHaveLength(1);
  });

  it("a plan with 2 sessions already refunded by support never pays them twice: ₹21,000", async () => {
    expertIsBanned();
    mockContext.mockResolvedValue(
      planContext({ delivered: 8, placedAhead: 2, sessionsRefunded: 2 }),
    );

    const summary = await ban("expert-user");

    expect(summary.refundedPaise).toBe(2_100_000);
    // The cancel is pinned to the removed-session count the quote read.
    expect(mockTransitionMentorship).toHaveBeenCalledWith(
      mockTx,
      expect.objectContaining({ where: { id: "sub-1", sessionsRefunded: 2 } }),
    );
  });

  it("collects a live plan with nothing placed ahead", async () => {
    expertIsBanned();
    // The database's answer for a plan with no future session.
    mockMentorshipFindMany.mockImplementation(async ({ where }) =>
      where.appointment?.occurrences ? [] : [{ id: "sub-1" }],
    );
    mockContext.mockResolvedValue(
      planContext({ delivered: 8, placedAhead: 0 }),
    );

    const summary = await ban("expert-user");

    expect(summary.engagementsCancelled).toBe(1);
    expect(summary.refundedPaise).toBe(2_400_000);
  });

  it("leaves a plan with every session held and none owed to the plan end", async () => {
    expertIsBanned();
    mockContext.mockResolvedValue(
      planContext({ delivered: 24, placedAhead: 0, windowState: "DELIVERED" }),
    );

    const summary = await ban("expert-user");

    expect(mockTransitionMentorship).not.toHaveBeenCalled();
    expect(summary.engagementsCancelled).toBe(0);
    expect(mockDrive).not.toHaveBeenCalled();
  });

  it("a support refund landing under the quote fails the plan into a re-run, with nothing refunded", async () => {
    expertIsBanned();
    mockContext.mockResolvedValue(
      planContext({ delivered: 8, placedAhead: 2 }),
    );
    mockTransitionMentorship.mockRejectedValueOnce(
      new IllegalTransitionError("Mentorship", "CANCELLED"),
    );
    mockPlanNow.mockResolvedValue({ status: "APPROVED", sessionsRefunded: 2 });

    const summary = await ban("expert-user");

    expect(summary.engagementsCancelled).toBe(0);
    expect(mockDrive).not.toHaveBeenCalled();
    expect(summary.failures).toEqual([
      expect.objectContaining({
        kind: "mentorship",
        id: "sub-1",
        error: expect.stringContaining("re-run"),
      }),
    ]);
  });

  it("a plan with a session under way is still ended, and that session refunds as undelivered", async () => {
    expertIsBanned();
    mockContext.mockResolvedValue({
      ...planContext({ delivered: 8, placedAhead: 1 }),
      scheduledStarts: unmoved(NOW - HOUR / 2),
      windowState: "IN_PROGRESS",
    });

    const summary = await ban("expert-user");

    expect(summary.engagementsCancelled).toBe(1);
    expect(summary.refundedPaise).toBe(2_400_000);
  });
});

describe("a ban on a single-session consultation", () => {
  it("not yet held: still refunds in full", async () => {
    expertIsBanned();
    mockMentorshipFindMany.mockResolvedValue([]);
    mockConsultationFindMany.mockResolvedValue([{ id: "con-1" }]);
    const session = planContext({ delivered: 0, placedAhead: 1 });
    balancePaise = 150_000;
    mockContext.mockResolvedValue({
      ...session,
      paidPayment: {
        id: "pay-1",
        amountPaise: 150_000,
        paymentIntent: "order_1",
        listPricePaise: 150_000,
        refundablePaise: 150_000,
      },
      sessionsTotal: null,
    });

    const summary = await ban("expert-user");

    expect(summary.engagementsCancelled).toBe(1);
    expect(summary.refundedPaise).toBe(150_000);
    expect(mockStampTranches).not.toHaveBeenCalled();
  });
});

describe("a ban on a learner who holds a class or webinar seat", () => {
  const DAY = 24 * HOUR;

  /** Hour-long sessions, one a day, with session 1 starting `firstStartMs` from now. */
  const daily = (count: number, firstStartMs: number) =>
    Array.from({ length: count }, (_, i) => {
      const startsAt = new Date(NOW + firstStartMs + i * DAY);
      const endsAt = new Date(startsAt.getTime() + HOUR);
      return {
        appointmentId: "appt-1",
        ordinal: i + 1,
        startsAt,
        endsAt,
        completionStatus: endsAt.getTime() <= NOW ? "COMPLETED" : "SCHEDULED",
        movedAt: null,
        hostCancelledAt: null,
        voidedAt: null,
        outcome: null,
      };
    });

  const learnerIsBanned = (seat: Partial<typeof mockSeat>) => {
    mockUserFindUnique.mockResolvedValue({
      learnerProfileId: "learner-profile",
      expertProfileId: null,
      learnerProfile: { id: "learner-profile" },
      expertProfile: null,
    });
    mockMentorshipFindMany.mockResolvedValue([]);
    Object.assign(mockSeat, {
      events: [{ webinarId: null, classId: "cls-1" }],
      upcoming: 1,
      amount: 800_000,
      listPaise: 800_000,
      paymentIntent: "order_seat",
      totalSessions: 8,
      sessionsPurchased: 8,
      ...seat,
    });
    balancePaise = mockSeat.amount;
  };

  it("after 3 of 8 class sessions: ₹5,000 back, the three delivered kept", async () => {
    learnerIsBanned({ occurrences: daily(8, -3 * DAY + 2 * HOUR) });

    const summary = await ban("learner-user");

    expect(mockStampOwedOrHeld).toHaveBeenCalledWith(mockTx, {
      paymentId: "pay-seat",
      amountPaise: 500_000,
      key: "moderation:appt-1:pay-seat",
      reason: STAFF_CANCEL_REFUND_REASON.MODERATION,
    });
    expect(summary.attendeeRemovals).toBe(1);
    expect(summary.refundedPaise).toBe(500_000);
  });

  it("banned while session 4 is under way: that session is not delivered, so still ₹5,000", async () => {
    learnerIsBanned({ occurrences: daily(8, -3 * DAY - HOUR / 2) });

    const summary = await ban("learner-user");

    expect(summary.refundedPaise).toBe(500_000);
  });

  it("a webinar that has not ended: the seat is refunded in full", async () => {
    learnerIsBanned({
      events: [{ webinarId: "web-1", classId: null }],
      amount: 100_000,
      totalSessions: null,
      sessionsPurchased: null,
      occurrences: daily(1, 2 * DAY),
    });

    const summary = await ban("learner-user");

    expect(mockStampOwedOrHeld).toHaveBeenCalledWith(
      mockTx,
      expect.objectContaining({ paymentId: "pay-seat", amountPaise: 100_000 }),
    );
    expect(summary.refundedPaise).toBe(100_000);
  });

  describe("on a seat paid entirely in credits", () => {
    const credits = { amount: 0, paymentIntent: "free_seat" };

    it("with nothing delivered: the credit is restored whole", async () => {
      learnerIsBanned({ ...credits, occurrences: daily(8, 2 * DAY) });

      const summary = await ban("learner-user");

      expect(summary.attendeeRemovals).toBe(1);
      expect(mockStampOwedOrHeld).toHaveBeenCalledWith(mockTx, {
        paymentId: "pay-seat",
        amountPaise: null,
        key: "moderation:appt-1:pay-seat",
        reason: STAFF_CANCEL_REFUND_REASON.MODERATION,
      });
    });

    it("after 3 of 8 sessions: the credits rail cannot split, so a person returns the rest", async () => {
      learnerIsBanned({
        ...credits,
        occurrences: daily(8, -3 * DAY + 2 * HOUR),
      });

      await ban("learner-user");

      expect(mockStampOwedOrHeld).not.toHaveBeenCalled();
      expect(recordSystemEvent).toHaveBeenCalledWith(
        expect.objectContaining({
          correlationId: "partial-credit:pay-seat",
          db: mockTx,
        }),
      );
    });

    it("a seat that was free to begin with owes nothing and writes no refund", async () => {
      learnerIsBanned({
        ...credits,
        listPaise: 0,
        occurrences: daily(8, 2 * DAY),
      });

      const summary = await ban("learner-user");

      expect(summary.attendeeRemovals).toBe(1);
      expect(mockStampOwedOrHeld).not.toHaveBeenCalled();
      expect(recordSystemEvent).not.toHaveBeenCalled();
    });
  });

  it("banned mid-webinar: the session has not ended, so the seat is still refunded in full", async () => {
    learnerIsBanned({
      events: [{ webinarId: "web-1", classId: null }],
      amount: 100_000,
      totalSessions: null,
      sessionsPurchased: null,
      occurrences: daily(1, -HOUR / 2),
    });

    const summary = await ban("learner-user");

    expect(summary.refundedPaise).toBe(100_000);
    // A seat is live while its event has a session that has not ended.
    expect(mockSessionsLeft).toHaveBeenCalledWith({
      where: expect.objectContaining({
        completionStatus: "SCHEDULED",
        endsAt: { gt: expect.any(Date) },
      }),
    });
  });

  it("a webinar that has ended has no session left: the seat is left alone and nothing is refunded", async () => {
    learnerIsBanned({
      events: [{ webinarId: "web-1", classId: null }],
      upcoming: 0,
      amount: 100_000,
      occurrences: daily(1, -2 * DAY),
    });

    const summary = await ban("learner-user");

    expect(summary.attendeeRemovals).toBe(0);
    expect(mockStampOwedOrHeld).not.toHaveBeenCalled();
    expect(mockDrive).not.toHaveBeenCalled();
  });
});

describe("a banned host's extra sessions still ahead", () => {
  it("are cancelled as staff when their class has no cancel of its own coming", async () => {
    expertIsBanned();
    mockMentorshipFindMany.mockResolvedValueOnce([]);
    mockHostedExtras.mockResolvedValueOnce([
      { id: "extra-1", extraOfAppointmentId: "class-appointment" },
    ]);

    const summary = await ban("expert-user");

    expect(mockCancelExtra).toHaveBeenCalledWith({
      parent: { appointmentId: "class-appointment" },
      extraId: "extra-1",
      actorUserId: "admin-1",
      byStaff: true,
    });
    expect(summary).toMatchObject({ engagementsCancelled: 1, failures: [] });
  });

  it("are looked for on the classes this expert owns, never on ones they co-host or that the ban cancels whole", async () => {
    expertIsBanned();
    mockMentorshipFindMany.mockResolvedValueOnce([]);
    await ban("expert-user");

    const [{ where }] = mockHostedExtras.mock.calls[0];
    const ahead = new Date(Date.now() + 24 * HOUR);
    const extraOf = (status: string, over: Record<string, unknown> = {}) => ({
      occurrences: [
        { completionStatus: "SCHEDULED", deletedAt: null, startsAt: ahead },
      ],
      extraOf: {
        class: {
          status,
          classPlan: { expertProfileId: "expert-profile", ...over },
        },
        occurrences: [{ completionStatus: "COMPLETED", startsAt: new Date(0) }],
      },
    });
    const live = extraOf("SCHEDULED");
    live.extraOf.occurrences = [
      { completionStatus: "SCHEDULED", startsAt: ahead },
    ];
    expect(matchesWhere(extraOf("COMPLETED"), where as never)).toBe(true);
    // Its last session is over but the completing pass has not run yet.
    expect(matchesWhere(extraOf("SCHEDULED"), where as never)).toBe(true);
    expect(matchesWhere(live, where as never)).toBe(false);
    expect(
      matchesWhere(
        extraOf("COMPLETED", { expertProfileId: "someone-else" }),
        where as never,
      ),
    ).toBe(false);
  });

  const ofPlan = (status: string, plan: Record<string, unknown>) => ({
    occurrences: [
      {
        completionStatus: "SCHEDULED",
        deletedAt: null,
        startsAt: new Date(Date.now() + 24 * HOUR),
      },
    ],
    extraOf: { mentorship: { status, ...plan } },
  });
  const searched = () => mockHostedExtras.mock.calls[0][0].where as never;

  it("are looked for on the expert's mentorships that are over; a live one's own cancel ends its extras", async () => {
    expertIsBanned();
    mockMentorshipFindMany.mockResolvedValueOnce([]);
    await ban("expert-user");

    const mine = { mentorshipPlan: { expertProfileId: "expert-profile" } };
    const other = { mentorshipPlan: { expertProfileId: "someone-else" } };
    expect(matchesWhere(ofPlan("COMPLETED", mine), searched())).toBe(true);
    expect(matchesWhere(ofPlan("APPROVED", mine), searched())).toBe(false);
    expect(matchesWhere(ofPlan("COMPLETED", other), searched())).toBe(false);
  });

  it("are looked for on a banned learner's own mentorships that are over", async () => {
    mockUserFindUnique.mockResolvedValue({
      learnerProfileId: "learner-profile",
      expertProfileId: null,
      learnerProfile: { id: "learner-profile" },
      expertProfile: null,
    });
    mockMentorshipFindMany.mockResolvedValueOnce([]);
    mockHostedExtras.mockResolvedValueOnce([
      { id: "extra-1", extraOfAppointmentId: "plan-appointment" },
    ]);
    await ban("learner-user");

    const mine = { requestedById: "learner-profile" };
    expect(matchesWhere(ofPlan("COMPLETED", mine), searched())).toBe(true);
    expect(matchesWhere(ofPlan("APPROVED", mine), searched())).toBe(false);
    expect(mockCancelExtra).toHaveBeenCalledWith(
      expect.objectContaining({
        parent: { appointmentId: "plan-appointment" },
        byStaff: true,
      }),
    );
  });

  it.each([
    [true, "Its extra sessions are cancelled too"],
    [false, "MODERATION"],
  ])(
    "are named in the live plan's own cancel notice only when it has some (%s)",
    async (extraAhead, words) => {
      const { notifyAppointmentCancelled } = await import("@/lib/novu");
      expertIsBanned();
      mockSeat.extraAhead = extraAhead;
      mockContext.mockResolvedValue(
        planContext({ delivered: 8, placedAhead: 2 }),
      );
      await ban("expert-user");
      const [, payload] = vi.mocked(notifyAppointmentCancelled).mock.calls[0];
      expect(payload.reason).toContain(words);
    },
  );
});

describe("a ban's transactions run under the allocation limits, not the 5-second default", () => {
  const LIMITS = { maxWait: 8_000, timeout: 30_000 };

  it("the plan cancel and the hosted event cancel", async () => {
    expertIsBanned();
    mockContext.mockResolvedValue(
      planContext({ delivered: 8, placedAhead: 2 }),
    );
    mockHostedWebinars.mockResolvedValueOnce([{ id: "web-1" }]);
    // The webinar is already terminal: its transaction opens and moves nothing.
    mockTransitionWebinar.mockRejectedValueOnce(
      new IllegalTransitionError("Webinar", "CANCELLED"),
    );

    const summary = await ban("expert-user");

    expect(summary.failures).toEqual([]);
    expect(mockTransaction.mock.calls.map(([, options]) => options)).toEqual([
      LIMITS,
      LIMITS,
    ]);
  });

  it("the banned learner's seat release", async () => {
    mockUserFindUnique.mockResolvedValue({
      learnerProfileId: "learner-profile",
      expertProfileId: null,
      learnerProfile: { id: "learner-profile" },
      expertProfile: null,
    });
    mockMentorshipFindMany.mockResolvedValue([]);
    Object.assign(mockSeat, {
      events: [{ webinarId: "web-1", classId: null }],
      upcoming: 1,
      amount: 800_000,
      listPaise: 800_000,
      totalSessions: null,
      sessionsPurchased: null,
      occurrences: [],
    });

    const summary = await ban("learner-user");

    expect(summary.attendeeRemovals).toBe(1);
    expect(mockTransaction.mock.calls.map(([, options]) => options)).toEqual([
      LIMITS,
    ]);
  });
});
