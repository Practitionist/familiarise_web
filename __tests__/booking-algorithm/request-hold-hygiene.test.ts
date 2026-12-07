/**
 * @jest-environment node
 */
/**
 * Anti-scalper cap for request-for-approval holds (booking-journey audit B1)
 * and the 48h PENDING-consultation expiry that keeps it honest.
 *
 * A PENDING request pins a tentative slot that blocks the consultant's
 * calendar; nothing used to bound how many one account could accumulate or
 * how long a hold could live (30 days, swept daily). These tests pin the cap
 * constant, the count query shape, and the expiry's slot release.
 */

import { BEING_MOVED } from "@/lib/data/needs-you";
import "./setup";

// The notify-me hooks are pinned by their own suites; here they stage nothing.
jest.mock("@/lib/booking/event-waitlist", () => ({
  stageSeatOpenedNotices: jest.fn(async () => ({ pages: [], email: null })),
  finishSeatOpenedNotices: jest.fn(async () => undefined),
  markEventWaitlistBooked: jest.fn(async () => ({ count: 0 })),
  expireEventWaitlist: jest.fn(async () => ({ expired: 0, purged: 0 })),
  hasLapsedEventWaitlist: jest.fn(async () => false),
}));
jest.mock("../../lib/prisma", () => {
  const db: Record<string, unknown> = {
    consultation: {
      findMany: jest.fn(),
      findUnique: jest.fn().mockResolvedValue(null),
      updateMany: jest.fn(),
      count: jest.fn(),
    },
    // The week-reminder scan sizes its consultant rotation first.
    consultantProfile: {
      count: jest.fn().mockResolvedValue(0),
      findMany: jest.fn().mockResolvedValue([]),
    },
    subscription: {
      findMany: jest.fn(),
      findUnique: jest.fn().mockResolvedValue(null),
      updateMany: jest.fn(),
    },
    appointmentOccurrence: {
      findMany: jest.fn().mockResolvedValue([]),
      updateManyAndReturn: jest.fn().mockResolvedValue([]),
    },
    bookingStatusHistory: {
      create: jest.fn().mockResolvedValue({}),
      // #1775 C-3 — the 48 h arm's refund-retry cohort; none here.
      findMany: jest.fn().mockResolvedValue([]),
    },
    payment: { findMany: jest.fn().mockResolvedValue([]) },
    appointment: { findMany: jest.fn().mockResolvedValue([]) },
    // The sweep's backup-interest expiry and purge arm.
    windowBackupInterest: {
      updateMany: jest.fn().mockResolvedValue({ count: 0 }),
      findMany: jest.fn().mockResolvedValue([]),
    },
    $disconnect: jest.fn(),
  };
  // The payment-pending arm now expires each request in its own transaction.
  db.$transaction = jest.fn(async (fn: (tx: unknown) => unknown) => fn(db));
  db.$queryRaw = jest.fn().mockResolvedValue([]);
  return { __esModule: true, default: db };
});

// B1's sweep routes refunds through booking-refund, whose module graph needs
// global fetch (absent in this env).
const refundBookingPayment = jest.fn();
jest.mock("../../lib/payments/operations/booking-refund", () => ({
  __esModule: true,
  refundBookingPayment: (...a: unknown[]) =>
    refundBookingPayment(...(a as [never])),
}));

// #1703 D2 — the consultee's "nobody answered" notice rides after each commit.
const mockNotifyExpired = jest.fn();
jest.mock("../../lib/booking/expiry-notices", () => ({
  UNANSWERED_REQUEST_REASON: "unanswered",
  notifyConsulteeRequestExpired: (...a: unknown[]) =>
    mockNotifyExpired(...(a as [])),
}));

// #1703 — the nudge pass imports the Novu service and outbox directly; both
// pull @novu/api, whose Request global the jsdom environment lacks.
jest.mock("../../lib/novu/service", () => ({
  notifyUnscheduledSubscriptionNudge: jest.fn().mockResolvedValue({
    success: true,
  }),
}));
jest.mock("../../lib/novu/outbox", () => ({
  deriveTransactionId: (...parts: unknown[]) => parts.join("|"),
}));
jest.mock("../../lib/email", () => ({
  EMAIL_BUDGET_MS: { JOB: 1 },
  stageUnscheduledSubscriptionNudgeEmail: jest.fn().mockResolvedValue({
    staged: [],
    renderFailures: 0,
  }),
}));

jest.mock("../../lib/cron/with-cron-lock", () => ({
  __esModule: true,
  // Pass-through so tests drive the unlocked core directly.
  withCronLock: (
    _key: string,
    _opts: unknown,
    fn: (lease: { signal: AbortSignal }) => unknown,
  ) => fn({ signal: new AbortController().signal }),
}));

import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import prisma from "../../lib/prisma";
import {
  MAX_ACTIVE_REQUESTS_PER_USER,
  countActiveConsultationRequests,
} from "../../lib/booking/request-caps";
import { expireStaleRequests } from "../../scripts/appointments/expire-stale-requests";

type ConsultationExpiryRead = {
  where: Record<string, unknown>;
  select?: Record<string, unknown>;
};

const isIdOnlyProjection = (select: Record<string, unknown> | undefined) =>
  select?.id === true && Object.keys(select).length === 1;

// Source-text pin (same style as approval-path-correctness.test.ts): the RFA
// route must acquire the CONSULTEE lock before the slot atoms — direct
// checkout uses consultee → atoms, and the reverse order here would be a
// classic ABBA deadlock against it (audit B8a).
const rfaRoute = readFileSync(
  resolve(__dirname, "../../app/api/scheduling/request-for-approval/route.ts"),
  "utf8",
);

describe("RFA route lock order", () => {
  it("takes the request cap, then the consultee lock, then the slot atoms", () => {
    const capAt = rfaRoute.indexOf("await lockRequestCap(");
    const consulteeAt = rfaRoute.indexOf("await lockConsulteeBooking(");
    const atomsAt = rfaRoute.indexOf("await lockSlotBatch(");
    expect(capAt).toBeGreaterThan(-1);
    expect(consulteeAt).toBeGreaterThan(capAt);
    expect(atomsAt).toBeGreaterThan(consulteeAt);
  });

  it("enforces the active-request cap before creating the hold", () => {
    expect(rfaRoute).toContain("countActiveConsultationRequests");
    expect(rfaRoute).toContain("MAX_ACTIVE_REQUESTS_PER_USER");
  });
});

describe("RFA active-request cap", () => {
  it("caps at 3 active pending requests per user", () => {
    expect(MAX_ACTIVE_REQUESTS_PER_USER).toBe(3);
  });

  it("counts only PENDING submitted requests of this consultee", async () => {
    (prisma.consultation.count as jest.Mock).mockResolvedValue(2);
    const n = await countActiveConsultationRequests(
      prisma as never,
      "consultee-profile-1",
    );
    expect(n).toBe(2);
    expect(prisma.consultation.count).toHaveBeenCalledWith({
      where: {
        requestedById: "consultee-profile-1",
        status: "PENDING",
        bookingSource: "REQUEST_SUBMITTED",
        requestedAt: { gte: expect.any(Date) },
        // A booking a reschedule put back to PENDING is not a new request.
        NOT: { appointment: BEING_MOVED },
      },
    });
  });
});

describe("48h PENDING consultation expiry releases pinned slots", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    (prisma.consultation.findMany as jest.Mock).mockResolvedValue([]);
    (prisma.subscription.findMany as jest.Mock).mockResolvedValue([]);
    (prisma.subscription.updateMany as jest.Mock).mockResolvedValue({
      count: 0,
    });
  });

  it("expires stale consultations by id and soft-cancels their tentative slots", async () => {
    const expiredRows = [
      {
        id: "c1",
        appointment: { id: "apt-1", organizationId: null, occurrences: [] },
        requestedBy: { user: { id: "u1", name: "Sam" } },
        consultationPlan: { title: "Plan" },
      },
      { id: "c2", appointment: { id: "apt-2" } },
      { id: "c3", appointment: null }, // slot-less placeholder
    ];
    // Both the bounded hold probe and the capped cohort share the stale WHERE;
    // the id-only projection identifies the probe regardless of query order.
    (prisma.consultation.findMany as jest.Mock).mockImplementation(
      async ({ where, select }: ConsultationExpiryRead) => {
        if (isIdOnlyProjection(select)) return [];
        // The request-expiring alert's window read: nothing lapses soon here.
        if (JSON.stringify(where).includes('"requestedAt":{"gte"')) return [];
        return where.status === "PENDING" ? expiredRows : [];
      },
    );
    // PR 2c — the sweep now refunds SUCCEEDED payments of expired rows.
    (prisma.appointment.findMany as jest.Mock).mockResolvedValue([]);
    (refundBookingPayment as jest.Mock).mockResolvedValue({
      status: "SUCCEEDED",
    });
    (prisma.consultation.updateMany as jest.Mock).mockResolvedValue({
      count: 3,
    });
    (
      prisma.appointmentOccurrence.updateManyAndReturn as jest.Mock
    ).mockResolvedValueOnce(
      Array.from({ length: 5 }, (_, i) => ({ id: `slot-${i}` })),
    );

    const result = await expireStaleRequests();

    expect(result.success).toBe(true);
    expect(result.consultationsExpired).toBe(3);
    expect(result.consultationSlotsReleased).toBe(5);
    // #1703 D2 — the 48 h expiry tells the consultee (c1 carries a party).
    expect(mockNotifyExpired).toHaveBeenCalledTimes(1);
    expect(mockNotifyExpired).toHaveBeenCalledWith(
      expect.objectContaining({
        appointmentId: "apt-1",
        consulteeUserId: "u1",
        reason: "unanswered",
      }),
    );

    // One transaction per consultation: the CAS guard rides the WHERE (only a
    // row still PENDING flips), and the release of its tentative holds commits
    // with it, so a failed release can never leave an EXPIRED request holding
    // the calendar. Freed by status: the row is CANCELLED and tombstoned,
    // never deleted (doctrine rule 2).
    for (const id of ["c1", "c2", "c3"]) {
      expect(prisma.consultation.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({ id, status: { in: ["PENDING"] } }),
          data: expect.objectContaining({ status: "EXPIRED" }),
        }),
      );
    }
    // c3 is a slot-less placeholder, so only two releases run.
    expect(
      prisma.appointmentOccurrence.updateManyAndReturn,
    ).toHaveBeenCalledTimes(2);
    expect(
      prisma.appointmentOccurrence.updateManyAndReturn,
    ).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          appointmentId: "apt-1",
          isTentative: true,
          deletedAt: null,
          completionStatus: { in: ["SCHEDULED", "UNVERIFIED", "RESCHEDULED"] },
        },
        data: expect.objectContaining({ completionStatus: "CANCELLED" }),
      }),
    );
  });

  it("is a no-op when nothing is stale", async () => {
    (prisma.consultation.findMany as jest.Mock).mockResolvedValue([]);

    const result = await expireStaleRequests();

    expect(result.consultationsExpired).toBe(0);
    expect(result.consultationSlotsReleased).toBe(0);
    // The stale-rescheduled-slot release (PR 2e) may fire independently —
    // assert the CONSULTATION-expiry release was NOT the one that ran. Both
    // arms now carry a completionStatus from-set, so the consultation arm is
    // identified by its appointmentId scope instead.
    const calls = (
      prisma.appointmentOccurrence.updateManyAndReturn as jest.Mock
    ).mock.calls;
    const consultationRelease = calls.find(
      ([args]) =>
        (args as { where?: { appointmentId?: unknown } })?.where
          ?.appointmentId !== undefined,
    );
    expect(consultationRelease).toBeUndefined();
  });
});
