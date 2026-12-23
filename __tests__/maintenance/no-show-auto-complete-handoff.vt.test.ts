/**
 * @vitest-environment node
 */

/**
 * #1504 — the consultant no-show refund was structurally unreachable.
 *
 * `auto-complete-appointments` runs at :07 and claims every APPROVED/SCHEDULED
 * consultation whose slots ended more than an hour ago;
 * `detect-consultant-no-shows` runs at :57, reads the same two statuses, and
 * only considers a booking whose slots ended more than two hours ago. The
 * completing job therefore always got there first, the booking was COMPLETED
 * before the detector could look at it, and the promised full refund for a
 * consultant who never joined could not fire in production.
 *
 * These pins hold the partition: an unattended consultation belongs to the
 * detector, an attended one belongs to auto-complete, and no consultation
 * belongs to neither.
 */

import { beforeEach, describe, expect, it, vi, type Mock } from "vitest";
const refundBookingPayment = vi.hoisted(() => vi.fn());
vi.mock("../../lib/payments/operations/booking-refund", () => ({
  __esModule: true,
  refundBookingPayment: (...a: unknown[]) =>
    refundBookingPayment(...(a as [never])),
}));

vi.mock("../../lib/enterprise/system-events", () => {
  const recordSystemError = vi.fn(async () => undefined);
  return {
    __esModule: true,
    recordSystemError,
    recordSystemErrorSafe: recordSystemError,
  };
});

vi.mock("../../lib/novu/service", () => ({
  __esModule: true,
  notifyAppointmentCompleted: vi.fn(async () => undefined),
  notifyAppointmentCancelled: vi.fn(async () => undefined),
  notifyRefundProcessed: vi.fn(async () => undefined),
}));

vi.mock("../../lib/support/create-ticket", () => ({
  __esModule: true,
  createSupportTicket: vi.fn(async function () {
    return { id: "ticket-1" };
  }),
}));

// The detector moves money only on Stream's settled record; this is what it stored.
const settlement: {
  current: Awaited<
    ReturnType<
      typeof import("../../lib/meetings/settle-attendance").settleOccurrenceAttendance
    >
  >;
} = vi.hoisted(() => ({ current: { kind: "settled", intervals: [] } }));
vi.mock("../../lib/meetings/settle-attendance", async () => ({
  ...(await vi.importActual<
    typeof import("../../lib/meetings/settle-attendance")
  >("../../lib/meetings/settle-attendance")),
  settleOccurrenceAttendance: vi.fn(async () => settlement.current),
}));

const reportStandingFinding = vi.hoisted(() =>
  vi.fn(async (..._args: unknown[]) => true),
);
// The proposed-verdict notices are rendered and staged with the proposal; this suite judges only who writes it.
vi.mock("../../lib/booking/outcome-notices", () => ({
  prepareProposedOutcomeNotices: vi.fn(async () => null),
  stageOutcomeNotices: vi.fn(async function () {
    return { bells: [], emails: [] };
  }),
}));
vi.mock("../../lib/novu/stage-then-attempt", () => ({
  flushNotificationsAfter: vi.fn(async () => undefined),
}));
vi.mock("../../lib/observability/standing-finding", () => ({
  __esModule: true,
  reportStandingFinding: (...a: unknown[]) => reportStandingFinding(...a),
}));

vi.mock("../../lib/cron/with-cron-lock", async () => ({
  readJobCheckpoint: undefined,
  __esModule: true,
  withCronLock: (
    await vi.importActual<typeof import("../fixtures/lock-mocks.vt")>(
      "../fixtures/lock-mocks.vt",
    )
  ).runWithLease,
  LONG_JOB_TTL_MS: 35 * 60 * 1000,
}));

// #1493 — the no-show detector's claim now runs through
// transitionConsultationRequest inside prisma.$transaction, which needs
// consultation.findUnique (the helper's pre-read) and bookingStatusHistory
// (the audit row it appends) alongside $transaction itself.
vi.mock("../../lib/prisma", () => {
  const client: Record<string, unknown> = {
    consultation: {
      findMany: vi.fn(),
      updateMany: vi.fn(),
      findUnique: vi.fn(),
    },
    webinar: { findMany: vi.fn(), updateMany: vi.fn() },
    class: { findMany: vi.fn(), updateMany: vi.fn() },
    mentorship: { findMany: vi.fn(), updateMany: vi.fn() },
    trial: { findMany: vi.fn() },
    // #1583 A-P0-05 — the no-show release now runs through
    // transitionOccurrenceCompletion (pre-read + updateManyAndReturn).
    appointmentOccurrence: {
      findMany: vi.fn(),
      updateMany: vi.fn(),
      updateManyAndReturn: vi.fn(),
      count: vi.fn(async () => 0),
    },
    supportCase: { findFirst: vi.fn() },
    maintenanceWindow: { findMany: vi.fn(async () => []) },
    platformIncident: { findMany: vi.fn(async () => []) },
    bookingStatusHistory: { create: vi.fn() },
    // The claim writes the expert's reliability strike.
    systemEvent: {
      create: vi.fn(async function () {
        return {};
      }),
    },
    // The claim stamps the owed refund; the drive clears it by CAS.
    payment: { updateMany: async () => ({ count: 1 }) },
    // The owed-refund stamp cancels the unsent payouts that batched the payment's earnings; none here.
    expertEarnings: { findMany: async () => [] },
    organizationEarnings: { findMany: async () => [] },
    refund: { findUnique: async () => null },
    // The completion stages its email in its transaction; no recipient reads back here.
    user: { findMany: vi.fn(async () => []) },
    $disconnect: vi.fn(),
  };
  client.$transaction = vi.fn((fn: (tx: unknown) => unknown) => fn(client));
  return { __esModule: true, default: client };
});

import prisma from "../../lib/prisma";
import { autoCompleteAppointments } from "../../scripts/appointments/auto-complete-appointments";
import { detectConsultantNoShows } from "../../scripts/appointments/detect-consultant-no-shows";
import {
  NO_SHOW_GRACE_MINUTES,
  NO_SHOW_HANDOFF_MINUTES,
  isPastNoShowHandoff,
} from "../../lib/booking/attendance";

const CONSULTANT = "user-consultant";
const LEARNER = "user-consultee";
const HOURLY_MINUTES = 60;

const db = prisma as unknown as Record<string, Record<string, Mock>> & {
  $disconnect: Mock;
};

function minutesAgo(minutes: number): Date {
  return new Date(Date.now() - minutes * 60 * 1000);
}

/**
 * A past, paid consultation; `attendees` is who Stream's settled record shows
 * and `completionStatus` is what the slot pass decided for its session.
 */
function consultation(
  endedMinutesAgo: number,
  attendees: string[],
  completionStatus = "SCHEDULED",
) {
  settlement.current = {
    kind: "settled",
    intervals: attendees.map((userId) => ({
      userId,
      joinedAt: minutesAgo(endedMinutesAgo + 60),
      leftAt: minutesAgo(endedMinutesAgo),
    })),
  };
  return {
    id: "cons-1",
    status: "APPROVED",
    consultationPlan: {
      title: "Career strategy",
      expertProfile: { userId: CONSULTANT, user: { name: "Consultant" } },
    },
    requestedBy: { userId: LEARNER, user: { name: "Consultee" } },
    appointment: {
      id: "apt-1",
      organizationId: null,
      payments: [
        {
          id: "pay-1",
          amountPaise: 150000,
          currency: "INR",
          paymentStatus: "SUCCEEDED",
        },
      ],
      occurrences: [
        {
          id: "occ-1",
          startsAt: minutesAgo(endedMinutesAgo + 60),
          endsAt: minutesAgo(endedMinutesAgo),
          completionStatus,
          outcome: null,
          isTentative: false,
          deletedAt: null,
          meeting: {
            id: "meeting-1",
            streamCallId: "call-1",
            extendedSeconds: 0,
            attendanceSettledAt: null,
            endedAt: minutesAgo(endedMinutesAgo),
            endedReason: "CALL_ENDED",
          },
        },
      ],
    },
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  for (const model of [
    "consultation",
    "webinar",
    "class",
    "mentorship",
    "trial",
    "appointmentOccurrence",
  ]) {
    db[model].findMany.mockResolvedValue([]);
    db[model].updateMany?.mockResolvedValue({ count: 1 });
  }
  // The release CAS moves the booking's one occurrence; `[]` is reserved for
  // the lost-race case below, where the claim must roll back.
  db.appointmentOccurrence.updateManyAndReturn.mockResolvedValue([
    { id: "occ-1", appointmentId: "apt-1" },
  ]);
  db.supportCase.findFirst.mockResolvedValue(null);
  db.consultation.findUnique.mockResolvedValue({
    status: "APPROVED",
    appointment: { id: "appt-1" },
  });
  db.bookingStatusHistory.create.mockResolvedValue({});
  refundBookingPayment.mockResolvedValue({
    amountRefundedPaise: 150000,
    rail: "GATEWAY",
  });
});

describe("#1504 the two hourly jobs partition past consultations", () => {
  it("auto-complete leaves an unattended consultation inside the grace window to the detector", async () => {
    db.consultation.findMany.mockResolvedValue([consultation(90, [LEARNER])]);

    const result = await autoCompleteAppointments();

    expect(result.consultationsCompleted).toBe(0);
    expect(db.consultation.updateMany).not.toHaveBeenCalled();
  });

  it("the detector then proposes it, parked UNVERIFIED, once it is past the grace window", async () => {
    db.consultation.findMany.mockResolvedValue([
      consultation(NO_SHOW_GRACE_MINUTES + 30, [LEARNER]),
    ]);

    const result = await detectConsultantNoShows();

    expect(result.detected).toBe(1);
    expect(db.appointmentOccurrence.updateManyAndReturn).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          completionStatus: "UNVERIFIED",
          outcome: "HOST_ABSENT",
        }),
      }),
    );
    expect(refundBookingPayment).not.toHaveBeenCalled();
    expect(db.consultation.updateMany).not.toHaveBeenCalled();
  });

  it("the detector proposes nothing when no live occurrence is left to take", async () => {
    // A concurrent writer took the session first: the proposal's CAS moves zero rows.
    db.consultation.findMany.mockResolvedValue([
      consultation(NO_SHOW_GRACE_MINUTES + 30, [LEARNER]),
    ]);
    db.appointmentOccurrence.updateManyAndReturn.mockResolvedValue([]);

    const result = await detectConsultantNoShows();

    expect(result.detected).toBe(0);
    expect(refundBookingPayment).not.toHaveBeenCalled();
  });

  it("auto-complete still completes a consultation the consultant attended", async () => {
    db.consultation.findMany.mockResolvedValue([
      consultation(90, [LEARNER, CONSULTANT], "COMPLETED"),
    ]);

    const result = await autoCompleteAppointments();

    expect(result.consultationsCompleted).toBe(1);
    expect(db.consultation.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ status: "COMPLETED" }),
      }),
    );
  });

  it("completes an unattended consultation the detector declined, so none is stranded", async () => {
    // Past the handoff deadline the detector has had its runs: it either
    // cancelled the booking (which removes it from this cohort) or decided not
    // to, and a booking neither job will claim must not exist.
    db.consultation.findMany.mockResolvedValue([
      consultation(NO_SHOW_HANDOFF_MINUTES + 10, [LEARNER], "UNVERIFIED"),
    ]);

    const result = await autoCompleteAppointments();

    expect(result.consultationsCompleted).toBe(1);
  });

  it("does not complete a subscription with entitlement remaining (#1766)", async () => {
    // Cycle one of a 12-plan is delivered and nothing is live: the old sweep
    // flipped the request to COMPLETED (terminal) and stranded the other 8.
    const delivered = Array.from({ length: 4 }, (_, i) => ({
      startsAt: minutesAgo((5 - i) * 24 * 60),
      endsAt: minutesAgo((5 - i) * 24 * 60 - 60),
      completionStatus: "COMPLETED",
      isTentative: false,
      deletedAt: null,
    }));
    db.mentorship.findMany.mockResolvedValue([
      {
        id: "sub-1",
        status: "APPROVED",
        sessionsTotal: 12,
        schedulingPeriodStartsAt: minutesAgo(6 * 24 * 60),
        schedulingTimezone: "UTC",
        mentorshipPlan: {
          title: "Intensive",
          totalSessions: 12,
          sessionsPerWeek: 4,
          durationInMonths: 3,
          expertProfile: { userId: CONSULTANT, user: { name: "C" } },
        },
        requestedBy: { userId: LEARNER, user: { name: "B" } },
        appointment: {
          id: "apt-sub",
          organizationId: null,
          occurrences: delivered,
        },
      },
    ]);

    const result = await autoCompleteAppointments();

    expect(result.subscriptionsCompleted).toBe(0);
    expect(db.mentorship.updateMany).not.toHaveBeenCalled();
  });

  it("pauses the handoff clock while maintenance holds the detector (#1746 B)", () => {
    const ended = minutesAgo(NO_SHOW_HANDOFF_MINUTES + 30);
    const degraded = [{ startsAt: minutesAgo(200), endsAt: minutesAgo(100) }];
    expect(isPastNoShowHandoff(ended)).toBe(true);
    expect(isPastNoShowHandoff(ended, new Date(), degraded)).toBe(false);
  });

  it("hands over only after the hourly detector has seen the booking past its grace window", () => {
    expect(
      NO_SHOW_HANDOFF_MINUTES - NO_SHOW_GRACE_MINUTES,
    ).toBeGreaterThanOrEqual(HOURLY_MINUTES);
  });

  it.each([
    { kind: "not-final" },
    { kind: "unavailable", throttled: false },
    { kind: "expired" },
    { kind: "too-early" },
  ] as const)(
    "the detector neither refunds nor strikes while Stream's record is $kind",
    async (unsettled) => {
      db.consultation.findMany.mockResolvedValue([
        consultation(NO_SHOW_GRACE_MINUTES + 30, [LEARNER]),
      ]);
      settlement.current = unsettled;

      const result = await detectConsultantNoShows();

      expect(result).toMatchObject({ detected: 0, unsettled: 1 });
      expect(refundBookingPayment).not.toHaveBeenCalled();
      expect(db.consultation.updateMany).not.toHaveBeenCalled();
      expect(db.systemEvent.create).not.toHaveBeenCalled();
      expect(reportStandingFinding).toHaveBeenCalledWith(
        expect.objectContaining({ ids: ["cons-1"] }),
      );
    },
  );
});
