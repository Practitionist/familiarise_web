/**
 * @vitest-environment node
 */

/**
 * The abandoned-payments run reads bite after bite until its start deadline:
 * a backlog larger than one bite drains in one run, a unit a bite read is never
 * read again by a later bite of that run, and no unit starts once the deadline
 * has passed. The holds arm stops at its share so the pay-link arms keep theirs.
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
vi.mock("../../lib/prisma", async () =>
  (
    await vi.importActual<typeof import("../fixtures/abandoned-payments-db")>(
      "../fixtures/abandoned-payments-db",
    )
  ).abandonedPaymentsDb(),
);
vi.mock("../../lib/referrals/service", () => ({
  reverseCreditsForPayment: vi.fn(async () => 0),
}));
vi.mock("../../lib/payments/core/razorpay", () => ({
  cancelRazorpayOrder: vi.fn(),
}));
vi.mock("../../lib/cron/with-cron-lock", async () => ({
  withCronLock: (
    await vi.importActual<typeof import("../fixtures/lock-mocks")>(
      "../fixtures/lock-mocks",
    )
  ).runWithLease,
}));
const mockSendPaymentLinkEmail = vi.hoisted(() => vi.fn());
vi.mock("../../lib/email", () => ({
  PAYMENT_LINK_REMINDER_EMAIL_TYPE: "PAYMENT_LINK_REMINDER",
  sendPaymentLinkEmail: (...a: unknown[]) =>
    mockSendPaymentLinkEmail(...(a as [])),
}));
vi.mock("../../lib/booking/expiry-notices", () => ({
  PAY_LINK_LAPSED_REASON: "lapsed",
  notifyLearnerRequestExpired: vi.fn(),
}));
const mockLapse = vi.hoisted(() => vi.fn());
vi.mock("../../lib/booking/lapse-approved-request", () => ({
  lapseApprovedRequest: (...a: unknown[]) => mockLapse(...(a as [])),
}));

import prisma from "../../lib/prisma";
import { cancelRazorpayOrder } from "../../lib/payments/core/razorpay";
import { SWEEP_START_DEADLINE_MS } from "../../lib/cron/run-deadline";
import {
  cleanupAbandonedPayments,
  cleanupExpiredApprovalPendingPayments,
  remindApprovalPaymentsDue,
} from "../../scripts/payments/cleanup-abandoned-payments";

type CohortRead = {
  take?: number;
  where: { id?: { notIn: string[] } };
};

const db = prisma as unknown as {
  appointment: { findMany: Mock };
  consultation: { findMany: Mock };
  mentorship: { findMany: Mock };
  emailOutbox: { findMany: Mock };
  __tx: {
    payment: { findUnique: Mock; updateMany: Mock };
    appointmentOccurrence: {
      count: Mock;
      updateManyAndReturn: Mock;
      findMany: Mock;
    };
    appointment: { updateMany: Mock };
    consultation: { findUnique: Mock; updateMany: Mock };
    bookingStatusHistory: { create: Mock };
  };
};
const tx = db.__tx;
const mockCancel = cancelRazorpayOrder as Mock;

/** What each cohort read excluded, copied at call time: the run reuses one seen list. */
let exclusions: string[][] = [];

/** A cohort read that honours the bite size and the run's seen-id exclusion. */
function servesCohort<T extends { id: string }>(rows: T[]) {
  return async (args: CohortRead) => {
    const seen = args.where.id?.notIn ?? [];
    exclusions.push([...seen]);
    return rows.filter((row) => !seen.includes(row.id)).slice(0, args.take);
  };
}

const LAPSED_AT = new Date("2026-01-01T00:00:00Z");

function abandonedHold(n: number) {
  return {
    id: `apt_${n}`,
    payments: [
      {
        id: `pay_${n}`,
        userId: `user_${n}`,
        paymentIntent: `order_${n}`,
        paymentGateway: "RAZORPAY",
        paymentStatus: "PENDING",
        expiresAt: LAPSED_AT,
      },
    ],
    consultation: { id: `cons_${n}` },
    mentorship: null,
    webinar: null,
    class: null,
    occurrences: [{ id: `slot_${n}`, isTentative: true }],
  };
}

function lapsedLink(n: number) {
  return {
    id: `cons_${n}`,
    requestedBy: { user: { id: `u_${n}`, name: "Sam" } },
    consultationPlan: {
      title: "Plan",
      expertProfile: { user: { name: "Olivia" } },
    },
    appointment: {
      id: `apt_${n}`,
      organizationId: null,
      payments: [
        {
          id: `pay_${n}`,
          paymentIntent: `order_${n}`,
          paymentGateway: "RAZORPAY",
          description: null,
        },
      ],
      occurrences: [{ startsAt: LAPSED_AT }],
    },
  };
}

const inSixHours = new Date(Date.now() + 6 * 60 * 60 * 1000);

function reminderCandidate(n: number) {
  return {
    id: `cons_${n}`,
    // Lower n is older, so it heads the oldest-first cohort.
    updatedAt: new Date(Date.UTC(2026, 0, 1, 0, n)),
    pendingPaymentUrl: `https://pay/${n}`,
    requestedBy: {
      user: { id: `u_${n}`, name: "Sam", email: `sam${n}@x.test` },
    },
    consultationPlan: { expertProfile: { user: { name: "Olivia" } } },
    appointment: {
      payments: [{ id: `pay_${n}`, amountPaise: 5000, expiresAt: inSixHours }],
    },
  };
}

const range = (count: number) => Array.from({ length: count }, (_, i) => i + 1);

beforeEach(() => {
  vi.clearAllMocks();
  exclusions = [];
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});

  db.appointment.findMany.mockResolvedValue([]);
  db.consultation.findMany.mockResolvedValue([]);
  db.mentorship.findMany.mockResolvedValue([]);
  db.emailOutbox.findMany.mockResolvedValue([]);
  mockCancel.mockResolvedValue("no_live_payment");

  tx.payment.findUnique.mockResolvedValue({
    paymentStatus: "PENDING",
    expiresAt: inSixHours,
  });
  tx.payment.updateMany.mockResolvedValue({ count: 1 });
  tx.appointmentOccurrence.count.mockResolvedValue(0);
  tx.appointmentOccurrence.updateManyAndReturn.mockResolvedValue([]);
  tx.appointmentOccurrence.findMany.mockResolvedValue([]);
  tx.appointment.updateMany.mockResolvedValue({ count: 1 });
  // The fixture request is PENDING: the narrow lapsed-link edge misses and the wide one wins.
  tx.consultation.updateMany.mockImplementation(async function (args: {
    where: { status: { in: string[] } };
  }) {
    return {
      count: args.where.status.in.includes("PENDING") ? 1 : 0,
    };
  });
  tx.consultation.findUnique.mockResolvedValue({ status: "PENDING" });
  tx.bookingStatusHistory.create.mockResolvedValue({});

  mockLapse.mockResolvedValue({ moved: 1, holdNotices: undefined });
  mockSendPaymentLinkEmail.mockResolvedValue({ success: true, staged: true });
});

afterEach(() => vi.restoreAllMocks());

describe("abandoned holds", () => {
  it("drains a backlog larger than one bite in one run", async () => {
    db.appointment.findMany.mockImplementation(
      servesCohort(range(5).map(abandonedHold)),
    );

    const result = await cleanupAbandonedPayments({ limit: 2 });

    expect(result).toMatchObject({
      success: true,
      cleanedCount: 5,
      totalProcessed: 5,
    });
    const reads: CohortRead[] = db.appointment.findMany.mock.calls.map(
      (call) => call[0],
    );
    expect(reads.map((read) => read.take)).toEqual([2, 2, 2]);
    expect(exclusions).toEqual([
      [],
      ["apt_1", "apt_2"],
      ["apt_1", "apt_2", "apt_3", "apt_4"],
    ]);
  });

  it("never reads a skipped unit again in the same run", async () => {
    db.appointment.findMany.mockImplementation(
      servesCohort(range(3).map(abandonedHold)),
    );
    mockCancel.mockImplementation(async (intent: string) =>
      intent === "order_1" ? "has_live_payment" : "no_live_payment",
    );

    const result = await cleanupAbandonedPayments({ limit: 1 });

    expect(result).toMatchObject({ cleanedCount: 2, skippedCount: 1 });
    expect(
      mockCancel.mock.calls.filter(([intent]) => intent === "order_1"),
    ).toHaveLength(1);
    // The skipped unit is still rotated, for the next run's cohort order.
    expect(tx.appointment.updateMany).toHaveBeenCalledWith({
      where: { id: "apt_1" },
      data: { updatedAt: expect.any(Date) },
    });
  });

  it("starts no unit once the start deadline has passed", async () => {
    const startedAt = 1_000_000;
    let clock = startedAt;
    vi.spyOn(Date, "now").mockImplementation(() => clock);
    db.appointment.findMany.mockImplementation(
      servesCohort(range(4).map(abandonedHold)),
    );
    // The first unit's gateway call outlasts the whole start budget.
    mockCancel.mockImplementation(async () => {
      clock += SWEEP_START_DEADLINE_MS;
      return "no_live_payment";
    });

    const result = await cleanupAbandonedPayments({ limit: 2, startedAt });

    expect(result).toMatchObject({ cleanedCount: 1, totalProcessed: 1 });
    expect(mockCancel).toHaveBeenCalledTimes(1);
    expect(db.appointment.findMany).toHaveBeenCalledTimes(1);
  });

  it("reads the whole cohort once when the caller sends no bite size", async () => {
    db.appointment.findMany.mockResolvedValue(range(3).map(abandonedHold));

    const result = await cleanupAbandonedPayments();

    expect(result.cleanedCount).toBe(3);
    expect(db.appointment.findMany).toHaveBeenCalledTimes(1);
  });
});

describe("lapsed pay-links", () => {
  it("drains a backlog larger than one bite in one run", async () => {
    db.consultation.findMany.mockImplementation(
      servesCohort(range(3).map(lapsedLink)),
    );

    // One bite is split across the two request kinds: one row of each.
    const result = await cleanupExpiredApprovalPendingPayments({ limit: 2 });

    expect(result).toMatchObject({
      success: true,
      cleanedCount: 3,
      totalProcessed: 3,
    });
  });

  it("reads nothing when its share of the bite is zero", async () => {
    const result = await cleanupExpiredApprovalPendingPayments({ limit: 0 });

    expect(result).toMatchObject({ success: true, totalProcessed: 0 });
    expect(db.consultation.findMany).not.toHaveBeenCalled();
    expect(db.mentorship.findMany).not.toHaveBeenCalled();
  });

  it("never retries a failed unit in the same run", async () => {
    db.consultation.findMany.mockImplementation(
      servesCohort(range(3).map(lapsedLink)),
    );
    mockLapse.mockImplementation(async (_tx: unknown, args: { id: string }) => {
      if (args.id === "cons_1") throw new Error("lapse failed");
      return { moved: 1, holdNotices: undefined };
    });

    const result = await cleanupExpiredApprovalPendingPayments({ limit: 2 });

    expect(result).toMatchObject({ cleanedCount: 2, errorCount: 1 });
    expect(
      mockLapse.mock.calls.filter(([, args]) => args.id === "cons_1"),
    ).toHaveLength(1);
  });
});

describe("pay-link reminders", () => {
  it("reaches the requests behind ones already reminded", async () => {
    db.consultation.findMany.mockImplementation(
      servesCohort(range(5).map(reminderCandidate)),
    );
    // The two oldest were reminded by an earlier run and still head the cohort.
    db.emailOutbox.findMany.mockResolvedValue([
      { entityRef: "payment:pay_1" },
      { entityRef: "payment:pay_2" },
    ]);

    const result = await remindApprovalPaymentsDue({ limit: 2 });

    expect(result).toMatchObject({ cleanedCount: 3, skippedCount: 2 });
    expect(
      mockSendPaymentLinkEmail.mock.calls.map(([args]) => args.paymentId),
    ).toEqual(["pay_3", "pay_4", "pay_5"]);
  });
});

describe("the arms share one start budget", () => {
  it("stops the holds and lapsed-link arms early and still runs reminders", async () => {
    const startedAt = 1_000_000;
    vi.spyOn(Date, "now").mockReturnValue(
      startedAt + SWEEP_START_DEADLINE_MS - 1_000,
    );
    db.appointment.findMany.mockImplementation(
      servesCohort(range(2).map(abandonedHold)),
    );
    db.consultation.findMany.mockImplementation(
      servesCohort(range(2).map(reminderCandidate)),
    );

    const holds = await cleanupAbandonedPayments({ limit: 2, startedAt });
    const links = await cleanupExpiredApprovalPendingPayments({
      limit: 2,
      startedAt,
    });
    const reminders = await remindApprovalPaymentsDue({ limit: 2, startedAt });

    expect(holds.totalProcessed).toBe(0);
    expect(links.totalProcessed).toBe(0);
    expect(mockCancel).not.toHaveBeenCalled();
    expect(mockLapse).not.toHaveBeenCalled();
    expect(reminders.cleanedCount).toBe(2);
  });

  it("starts no reminder once the whole budget is spent", async () => {
    const startedAt = 1_000_000;
    vi.spyOn(Date, "now").mockReturnValue(startedAt + SWEEP_START_DEADLINE_MS);
    db.consultation.findMany.mockImplementation(
      servesCohort(range(2).map(reminderCandidate)),
    );

    const reminders = await remindApprovalPaymentsDue({ limit: 2, startedAt });

    expect(reminders.totalProcessed).toBe(0);
    expect(mockSendPaymentLinkEmail).not.toHaveBeenCalled();
  });
});
