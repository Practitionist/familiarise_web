/**
 * @vitest-environment node
 */

// Invariant: cancel stamps a durable refund-owed marker inside its tx and refunds post-commit under dedupeKey `cancel:<appointmentId>:<paymentId>`; its email opens the booking.

import { beforeEach, describe, expect, it, vi } from "vitest";
import "../../booking-algorithm/setup";

const APPT = vi.hoisted(() => "clzzzzzzz000appointment1");
const QUOTED_PAISE = 50_000;

const txCalls: { model: string; op: string; arg: unknown }[] = vi.hoisted(
  () => [],
);
const tracked = vi.hoisted(
  () => (model: string, op: string) =>
    vi.fn(async (arg: unknown) => {
      txCalls.push({ model, op, arg });
      return { count: 1 };
    }),
);
const makeTx = await vi.hoisted(async () => {
  const { createMockRevocationRetryTable } =
    await import("../../fixtures/stream-mocks");
  return () => ({
    appointment: {
      update: tracked("appointment", "update"),
      updateMany: tracked("appointment", "updateMany"),
    },
    payment: {
      update: tracked("payment", "update"),
      updateMany: tracked("payment", "updateMany"),
      findMany: async () => [],
      count: async () => 0,
    },
    // The owed-refund stamp cancels the unsent payouts that batched the payment's earnings; none here.
    expertEarnings: { findMany: async () => [] },
    organizationEarnings: { findMany: async () => [] },
    consultation: { findUnique: async () => ({ status: "SCHEDULED" }) },
    // No member paid for a session past the organisation's limit.
    overageEvent: { findMany: async () => [] },
    // The pending-void gate's read: no void of this booking waits on a verdict.
    appointmentOccurrence: { findMany: async () => [] },
    streamRevocationOutbox: createMockRevocationRetryTable(),
  });
});

const appointmentRow = vi.hoisted(() => ({
  id: APPT,
  organizationId: null,
  appointmentType: "CONSULTATION",
  consultationId: "cons-1",
  mentorshipId: null,
  consultation: {
    id: "cons-1",
    requestedById: "learner-profile",
    consultationPlan: {
      id: "plan-1",
      title: "Plan",
      organizationId: null,
      expertProfileId: "expert-profile",
      expertProfile: { user: { id: "u-expert", name: "C" } },
    },
    requestedBy: { user: { id: "u-learner", name: "E" } },
  },
  mentorship: null,
  webinar: null,
  class: null,
  occurrences: [{ startsAt: new Date("2030-01-01T10:00:00Z") }],
}));

vi.mock("../../../lib/prisma", () => ({
  __esModule: true,
  default: {
    // No dispute on these payments waits for its figure.
    dispute: { findFirst: async () => null },
    appointment: { findUnique: async () => appointmentRow },
    orgMembership: { findUnique: async () => null },
    payment: { updateMany: async () => ({ count: 1 }) },
    refund: { findUnique: async () => null },
    $transaction: async (cb: (tx: unknown) => Promise<unknown>) => cb(makeTx()),
  },
}));
vi.mock("../../../lib/auth-helpers", () => ({
  __esModule: true,
  requireApiAuth: async () => ({
    session: {
      user: {
        id: "u-learner",
        role: "LEARNER",
        learnerProfileId: "learner-profile",
        expertProfileId: null,
        name: "E",
      },
    },
  }),
  isPrivileged: () => false,
}));
vi.mock("../../../lib/rate-limit", () => ({
  __esModule: true,
  applyRateLimit: async () => null,
  eventMutationLimiter: {},
}));
vi.mock("../../../utils/appointmentlock", async () => {
  const tiers = {
    withAppointmentLock: async (_id: string, fn: () => Promise<unknown>) =>
      fn(),
    withEventCheckoutLock: async (
      _key: unknown,
      fn: (renew: () => Promise<void>) => Promise<unknown>,
    ) => fn(async () => undefined),
  };
  return {
    ...(
      await vi.importActual<typeof import("../../fixtures/lock-mocks")>(
        "../../fixtures/lock-mocks",
      )
    ).lockDoubles(),
    __esModule: true,
    AppointmentBusyError: class extends Error {},
    BookingLockUnavailableError: class extends Error {},
    ...tiers,
    // The door reads its tiers at once, as the real one gives them.
    requestLockTiers: () => tiers,
    renewAppointmentLock: async () => undefined,
  };
});
vi.mock("../../../lib/booking/participants", () => ({
  PAID_PARTICIPANT_STATUSES: undefined,
  __esModule: true,
  liveParticipant: () => ({}),
  paidParticipant: () => ({}),
  transitionParticipant: async () => 1,
}));
vi.mock("../../../lib/booking/transitions", () => ({
  RESCHEDULE_OPEN_STATUSES: undefined,
  __esModule: true,
  CANCELLABLE_FROM: ["SCHEDULED"],
  EVENT_ALLOWED_FROM: { CANCELLED: [] },
  SLOT_RESCHEDULABLE_FROM: ["SCHEDULED"],
  transitionClassEvent: vi.fn(),
  transitionConsultationRequest: vi.fn(async () => 1),
  transitionOccurrenceCompletion: vi.fn(async () => 1),
  transitionMentorshipRequest: vi.fn(),
  transitionWebinarEvent: vi.fn(),
}));
vi.mock("../../../lib/booking/backup-interest", () => ({
  __esModule: true,
  flushBackupInterestNotices: async () => undefined,
  stageNoticesForAppointmentHolds: async () => null,
}));
vi.mock("../../../lib/booking/reschedule-decline", () => ({
  __esModule: true,
  declineOpenReschedules: async () => undefined,
}));
vi.mock("../../../lib/booking/cancellation-scope", () => ({
  LIVE_SLOT_WHERE: undefined,
  __esModule: true,
  readCancelWindowState: async () => "BEFORE",
  resolveBookingRefundContext: async () => ({
    windowState: "BEFORE",
    unsettledVoidIds: [],
    awaitingVerdictIds: [],
    alreadyRefundedPaise: 0,
    policy: {},
    hoursUntilNextSession: 100,
    slotsTotal: 1,
    sessionsRemaining: 1,
    sessionsTotal: 1,
    sessionsCompleted: 0,
    scheduledStarts: [],
    paidPayment: {
      id: "pay-1",
      amountPaise: 100_000,
      refundablePaise: 100_000,
      goodwillPaise: 0,
      paymentIntent: "order_abc",
    },
  }),
}));
vi.mock("../../../lib/payments/operations/cancellation-policy", () => ({
  __esModule: true,
  quoteBookingRefund: () => ({
    refundPct: 50,
    tierRefundPct: 50,
    refundPaise: 50_000,
    creditRestoresInFull: false,
    outage: { sessions: 0, paise: 0 },
    member: { refundPaise: 0, cancelledPaise: 0 },
  }),
}));
const refundBookingPayment = vi.hoisted(() => vi.fn());
vi.mock("../../../lib/payments/operations/booking-refund", () => ({
  __esModule: true,
  refundBookingPayment: (...a: unknown[]) => refundBookingPayment(...a),
}));
vi.mock("../../../lib/payments/operations/refund", () => ({
  __esModule: true,
  findDedupedRefund: async () => null,
  isModelledRefundRefusal: () => false,
  RefundGatewayError: class extends Error {},
  RefundValidationError: class extends Error {},
}));
vi.mock("../../../lib/payments/operations/event-refunds", () => ({
  __esModule: true,
  classSeriesLedgers: async () => null,
  refundWholeEventPayments: async () => null,
  stampWholeEventRefundsOwed: async () => new Map(),
}));
vi.mock("../../../lib/payments/dispute-guard", () => ({
  __esModule: true,
  hasActiveDisputeForAppointment: async () => false,
}));
vi.mock("../../../lib/booking/mentorship-cycle", () => ({
  __esModule: true,
  stampTranchesOnCancel: async () => undefined,
}));
vi.mock("../../../lib/enterprise/system-events", () => ({
  __esModule: true,
  recordSystemErrorSafe: vi.fn(async () => undefined),
}));
vi.mock("../../../lib/observability/report", () => ({
  __esModule: true,
  reportSentryError: vi.fn(),
}));
vi.mock("../../../lib/enterprise/suspended-member-sessions", () => ({
  __esModule: true,
  isSuspendedInFundingOrg: async () => false,
  membershipSuspendedResponse: vi.fn(),
}));
vi.mock("../../../lib/booking/org-actor", () => ({
  __esModule: true,
  recordActForOrg: vi.fn(),
  resolveOrgActor: async () => null,
}));
vi.mock("../../../lib/collaborators/recipients", () => ({
  __esModule: true,
  collaboratorUserIds: async () => [],
}));
vi.mock("../../../lib/novu/stage-then-attempt", () => ({
  __esModule: true,
  flushNotificationsAfter: async () => undefined,
}));
vi.mock("../../../lib/email", () => ({
  __esModule: true,
  refundOnItsWay: () => "refund",
}));
const mockStageCancelled = vi.hoisted(() =>
  vi.fn(async (..._a: unknown[]) => [] as never[]),
);
vi.mock("../../../lib/email/senders/booking", () => ({
  __esModule: true,
  stageAppointmentCancelledEmail: (...a: unknown[]) => mockStageCancelled(...a),
}));
import { NextRequest } from "next/server";
import { notifyAppointmentCancelled } from "../../../lib/novu";
import { POST } from "../../../app/api/appointments/[appointmentId]/cancel/route";

type Write = { data?: Record<string, unknown> };

// Implementation-agnostic: a refundOwed* column on either row, or a Payment `Auto-refund pending:` description.
function owedMarkerWrites() {
  return txCalls.filter(({ model, arg }) => {
    const data = (arg as Write).data ?? {};
    if ("refundOwedPaise" in data || "refundOwedKey" in data) return true;
    return (
      model === "payment" &&
      typeof data.description === "string" &&
      data.description.startsWith("Auto-refund pending:")
    );
  });
}

beforeEach(() => {
  txCalls.length = 0;
  vi.mocked(notifyAppointmentCancelled, { deep: true }).mockResolvedValue([]);
  refundBookingPayment.mockReset();
  refundBookingPayment.mockRejectedValue(new Error("gateway 503"));
});

const cancel = () =>
  POST(
    new NextRequest("http://localhost/x", {
      method: "POST",
      body: JSON.stringify({ expectedRefundPaise: QUOTED_PAISE }),
    }),
    { params: Promise.resolve({ appointmentId: APPT }) },
  );

describe("cancel route: refund owed durability", () => {
  it("stamps an owed marker with the quoted amount inside the cancel tx", async () => {
    const res = await cancel();
    expect(res.status).toBe(200);

    const markers = owedMarkerWrites();
    expect(markers.length).toBeGreaterThan(0);
    expect(JSON.stringify(markers.map((m) => m.arg))).toContain(
      String(QUOTED_PAISE),
    );
  });

  it("links the parties' email to the booking itself, an organisation's booking included", async () => {
    const row = appointmentRow as { organizationId: string | null };
    row.organizationId = "org-1";
    try {
      expect((await cancel()).status).toBe(200);
    } finally {
      row.organizationId = null;
    }
    expect(mockStageCancelled).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        dashboardUrl: expect.stringMatching(
          new RegExp(`/dashboard/go/auto/appointments/${APPT}$`),
        ),
      }),
    );
  });

  it("refunds post-commit under dedupeKey cancel:<appointmentId>", async () => {
    await cancel();
    expect(refundBookingPayment).toHaveBeenCalledWith(
      expect.objectContaining({
        amountPaise: QUOTED_PAISE,
        dedupeKey: `cancel:${APPT}:pay-1`,
      }),
    );
  });
});
