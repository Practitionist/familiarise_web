/**
 * @vitest-environment node
 */

/**
 * #1169 / #1319 — the abandoned-payment sweeper.
 *
 * The sweep used to DELETE the request, which cascaded the Appointment and
 * every Payment under it (#1074 class). It now soft-cancels: the request moves
 * to EXPIRED through the CAS helper, the slots are tombstoned by status, and
 * the money rows stay readable. Three things are pinned here: no delete member
 * exists on the mock (a surviving delete path throws a TypeError rather than
 * passing), the referral-credit reversal still runs before the rows are
 * expired inside the same transaction, and a CAS miss escapes that transaction
 * so the reversal rolls back with it instead of committing on a paid booking.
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
const order: string[] = [];

vi.mock("../../lib/prisma", () => {
  const tx = {
    payment: {
      findUnique: vi.fn(),
      update: vi.fn(),
      updateMany: vi.fn(),
    },
    appointmentOccurrence: {
      count: vi.fn(),
      updateManyAndReturn: vi.fn(),
      findMany: vi.fn(),
      update: vi.fn(),
    },
    appointment: { updateMany: vi.fn() },
    appointmentParticipant: {
      updateMany: vi.fn().mockResolvedValue({ count: 2 }),
    },
    consultation: { findUnique: vi.fn(), updateMany: vi.fn() },
    mentorship: { findUnique: vi.fn(), updateMany: vi.fn() },
    // #1319 A12 — every CAS helper appends its history row in the same tx.
    bookingStatusHistory: { create: vi.fn() },
    bookingUtilization: { findUnique: vi.fn().mockResolvedValue(null) },
  };
  const client = {
    ...tx,
    appointment: {
      findMany: vi.fn(),
      findFirst: vi.fn(),
      updateMany: tx.appointment.updateMany,
    },
    $transaction: vi.fn((fn: (t: unknown) => Promise<unknown>) => fn(tx)),
    __tx: tx,
  };
  return { __esModule: true, default: client };
});

vi.mock("../../lib/referrals/service", () => ({
  reverseCreditsForPayment: vi.fn(),
}));
vi.mock("../../lib/payments/core/razorpay", () => ({
  cancelRazorpayOrder: vi.fn().mockResolvedValue("no_live_payment"),
}));

vi.mock("../../lib/cron/with-cron-lock", async () => ({
  withCronLock: vi.fn(
    (
      await vi.importActual<typeof import("../fixtures/lock-mocks.vt")>(
        "../fixtures/lock-mocks.vt",
      )
    ).runWithLease,
  ),
  CronLockHeldError: class CronLockHeldError extends Error {},
  CronLockUnavailableError: class CronLockUnavailableError extends Error {},
}));

import prisma from "../../lib/prisma";
import { reverseCreditsForPayment } from "../../lib/referrals/service";
import { cancelRazorpayOrder } from "../../lib/payments/core/razorpay";
import {
  cancelGatewayIntents,
  cleanupAbandonedPayments,
  retireOrphanPendingPayment,
} from "../../scripts/payments/cleanup-abandoned-payments";
import { REQUEST_ALLOWED_FROM } from "../../lib/booking/transitions";
import { IllegalTransitionError } from "../../lib/enterprise/transitions";

const db = await vi.hoisted(async () => {
  const { default: prisma } = await import("../../lib/prisma");
  return prisma as unknown as {
    appointment: { findMany: Mock; findFirst: Mock };
    $transaction: Mock;
    __tx: {
      payment: {
        findUnique: Mock;
        update: Mock;
        updateMany: Mock;
      };
      appointmentOccurrence: {
        count: Mock;
        updateManyAndReturn: Mock;
        findMany: Mock;
        update: Mock;
      };
      appointment: { updateMany: Mock };
      appointmentParticipant: { updateMany: Mock };
      consultation: { findUnique: Mock; updateMany: Mock };
      mentorship: { findUnique: Mock; updateMany: Mock };
      bookingStatusHistory: { create: Mock };
    };
  };
});
const tx = vi.hoisted(() => db.__tx);
const mockReverse = reverseCreditsForPayment as Mock;

/** When the fixture's hold lapsed; the expiry CAS restates it. */
const LAPSED_AT = new Date("2026-01-01T00:00:00Z");
/** The expiry CAS: the status, the order and the hold deadline the sweep read. */
const EXPIRE_WHAT_WAS_READ = {
  where: {
    id: "pay_1",
    paymentStatus: "PENDING",
    paymentIntent: "order_abc",
    expiresAt: LAPSED_AT,
  },
  data: { paymentStatus: "EXPIRED" },
};

/** One abandoned consultation with a single PENDING Razorpay payment. */
function abandonedConsultation() {
  return {
    id: "apt_1",
    payments: [
      {
        id: "pay_1",
        userId: "user_1",
        paymentIntent: "order_abc",
        paymentGateway: "RAZORPAY",
        paymentStatus: "PENDING",
        expiresAt: LAPSED_AT,
      },
    ],
    consultation: { id: "cons_1" },
    mentorship: null,
    webinar: null,
    class: null,
    occurrences: [{ id: "slot_1", isTentative: true }],
  };
}

/** The soft-delete write; a rotation touch of `updatedAt` is a different call. */
const TOMBSTONE = {
  where: { id: "apt_1", deletedAt: null },
  data: { deletedAt: expect.any(Date) },
};

beforeEach(() => {
  vi.clearAllMocks();
  order.length = 0;

  db.appointment.findMany.mockResolvedValue([abandonedConsultation()]);
  tx.payment.findUnique.mockResolvedValue({
    id: "pay_1",
    paymentStatus: "PENDING",
  });
  tx.payment.update.mockResolvedValue({});
  tx.payment.updateMany.mockResolvedValue({ count: 1 });
  tx.appointmentOccurrence.count.mockResolvedValue(0);
  tx.appointmentOccurrence.updateManyAndReturn.mockImplementation(() => {
    order.push("cancelSlots");
    return Promise.resolve([{ id: "slot_1" }]);
  });
  tx.appointmentOccurrence.findMany.mockResolvedValue([
    { id: "slot_1", completionStatus: "SCHEDULED" },
  ]);
  tx.appointmentOccurrence.update.mockResolvedValue({});
  tx.appointment.updateMany.mockImplementation(() => {
    order.push("tombstoneAppointment");
    return Promise.resolve({ count: 1 });
  });
  // CAS-faithful: the fixture is PENDING, so the lapsed-link attempt (#1703,
  // fromIn APPROVED_PENDING_PAYMENT) matches nothing and the wide edge wins.
  tx.consultation.updateMany.mockImplementation(
    (args: { where: { status: { in: string[] } } }) => {
      if (!args.where.status.in.includes("PENDING")) {
        return Promise.resolve({ count: 0 });
      }
      order.push("expireConsultation");
      return Promise.resolve({ count: 1 });
    },
  );
  tx.mentorship.updateMany.mockResolvedValue({ count: 1 });
  tx.consultation.findUnique.mockResolvedValue({ status: "PENDING" });
  tx.mentorship.findUnique.mockResolvedValue({ status: "PENDING" });
  tx.bookingStatusHistory.create.mockResolvedValue({});
  mockReverse.mockImplementation(() => {
    order.push("reverseCredits");
    return Promise.resolve(500);
  });

  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => vi.restoreAllMocks());

describe("cleanupAbandonedPayments — soft-cancel + credit reversal (#1319)", () => {
  it("restores credits for every pending payment it expires", async () => {
    const result = await cleanupAbandonedPayments();

    expect(mockReverse).toHaveBeenCalledTimes(1);
    expect(mockReverse).toHaveBeenCalledWith("pay_1", tx);
    expect(result.cleanedCount).toBe(1);
    expect(result.success).toBe(true);
  });

  it("never deletes: the request is EXPIRED through the CAS, slots and appointment are tombstoned", async () => {
    await cleanupAbandonedPayments();

    // The cohort's money predicate is re-evaluated by the UPDATE itself: a
    // capture that landed since the read matches zero rows.
    expect(tx.consultation.updateMany).toHaveBeenCalledWith({
      where: {
        id: "cons_1",
        appointment: { payments: { none: { paymentStatus: "SUCCEEDED" } } },
        status: { in: REQUEST_ALLOWED_FROM.EXPIRED },
      },
      data: { status: "EXPIRED" },
    });
    expect(tx.appointmentOccurrence.updateManyAndReturn).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          appointmentId: "apt_1",
          deletedAt: null,
        }),
        data: expect.objectContaining({
          completionStatus: "CANCELLED",
          deletedAt: expect.any(Date),
        }),
      }),
    );
    expect(tx.appointment.updateMany).toHaveBeenCalledWith({
      where: { id: "apt_1", deletedAt: null },
      data: { deletedAt: expect.any(Date) },
    });
    // The 1:1 hold's HELD seats go with it; a settled seat is never touched.
    expect(tx.appointmentParticipant.updateMany).toHaveBeenCalledWith({
      where: {
        AND: [{ appointmentId: "apt_1" }, { status: { in: ["HELD"] } }],
      },
      data: { status: "CANCELLED" },
    });
  });

  it("reverses credits before the rows are expired, inside the transaction", async () => {
    await cleanupAbandonedPayments();

    expect(order).toEqual([
      "reverseCredits",
      "expireConsultation",
      "cancelSlots",
      "tombstoneAppointment",
    ]);
    const [, handle] = mockReverse.mock.calls[0];
    expect(handle).toBe(tx);
    expect(handle).not.toBe(prisma);
  });

  it("marks the payment EXPIRED rather than FAILED", async () => {
    await cleanupAbandonedPayments();

    // Conditional on what the sweep read: a capture keeps SUCCEEDED, and a
    // checkout re-minted on the row (new order or new deadline) is not expired.
    expect(tx.payment.updateMany).toHaveBeenCalledWith(EXPIRE_WHAT_WAS_READ);
    expect(tx.payment.update).not.toHaveBeenCalled();
  });

  it("touches nothing when the payment succeeded mid-sweep", async () => {
    tx.payment.findUnique.mockResolvedValue({
      id: "pay_1",
      paymentStatus: "SUCCEEDED",
    });

    const result = await cleanupAbandonedPayments();

    expect(mockReverse).not.toHaveBeenCalled();
    expect(tx.consultation.updateMany).not.toHaveBeenCalled();
    expect(tx.appointment.updateMany).not.toHaveBeenCalledWith(TOMBSTONE);
    expect(tx.payment.update).not.toHaveBeenCalled();
    expect(result.errorCount).toBe(0);
  });

  it("restores nothing and releases nothing when a capture won the payment CAS", async () => {
    tx.payment.updateMany.mockResolvedValue({ count: 0 });

    const result = await cleanupAbandonedPayments();

    expect(mockReverse).not.toHaveBeenCalled();
    expect(tx.consultation.updateMany).not.toHaveBeenCalled();
    expect(tx.appointment.updateMany).not.toHaveBeenCalledWith(TOMBSTONE);
    expect(result.skippedCount).toBe(1);
  });

  it("skips the row, without an error, when the CAS finds it already moved on", async () => {
    // A capture or an approval landed between the cohort read and the write.
    tx.consultation.updateMany.mockResolvedValue({ count: 0 });

    const result = await cleanupAbandonedPayments();

    expect(tx.appointmentOccurrence.updateManyAndReturn).not.toHaveBeenCalled();
    expect(tx.appointment.updateMany).not.toHaveBeenCalledWith(TOMBSTONE);
    expect(result.errorCount).toBe(0);
    expect(result.skippedCount).toBe(1);
    expect(result.cleanedCount).toBe(0);
  });

  it("lets the CAS miss escape the transaction so the credit restoration rolls back", async () => {
    // Swallowing IllegalTransitionError inside the callback would COMMIT the
    // payment expiry and the credit reversal that ran before the CAS — credits
    // handed back on a booking whose capture landed mid-transaction. The
    // rejection is what makes Prisma roll the whole unit back.
    tx.consultation.updateMany.mockResolvedValue({ count: 0 });

    await cleanupAbandonedPayments();

    expect(mockReverse).toHaveBeenCalledWith("pay_1", tx);
    await expect(db.$transaction.mock.results[0].value).rejects.toThrow(
      IllegalTransitionError,
    );
  });

  it("still frees the slot when the credit reversal fails", async () => {
    mockReverse.mockRejectedValue(new Error("credit ledger unavailable"));

    const result = await cleanupAbandonedPayments();

    expect(tx.consultation.updateMany).toHaveBeenCalled();
    expect(result.cleanedCount).toBe(1);
    expect(result.success).toBe(true);
  });

  it("keeps a confirmed appointment, releases only the tentative holds, and still returns its credits", async () => {
    tx.appointmentOccurrence.count.mockResolvedValue(1);

    await cleanupAbandonedPayments();

    expect(mockReverse).toHaveBeenCalledWith("pay_1", tx);
    expect(tx.consultation.updateMany).not.toHaveBeenCalled();
    expect(tx.appointment.updateMany).not.toHaveBeenCalled();
    expect(tx.appointmentOccurrence.updateManyAndReturn).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          appointmentId: "apt_1",
          isTentative: true,
          deletedAt: null,
        }),
        data: expect.objectContaining({ completionStatus: "CANCELLED" }),
      }),
    );
  });
});

/**
 * #1459 — the Netlify ticker gives this sweep a six-second budget and the
 * cancels used to run one after another, so five stuck payments were enough to
 * spend it all and every tick aborted mid-sweep. The cancels now fan out, and
 * the ceiling on that fan-out is the only thing keeping the sweep from opening
 * an unbounded burst against the gateway.
 */
describe("cleanupAbandonedPayments gateway cancel concurrency (#1459)", () => {
  it("never has more than five gateway cancels in flight", async () => {
    let inFlight = 0;
    let peak = 0;
    (cancelRazorpayOrder as Mock).mockImplementation(async () => {
      inFlight++;
      peak = Math.max(peak, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 1));
      inFlight--;
      return "no_live_payment";
    });

    const payments = Array.from({ length: 12 }, (_, i) => ({
      id: `pay_${i}`,
      paymentIntent: `order_${i}`,
      paymentGateway: "RAZORPAY" as const,
    }));

    const checks = await cancelGatewayIntents(payments);

    expect(cancelRazorpayOrder).toHaveBeenCalledTimes(12);
    expect(peak).toBeLessThanOrEqual(5);
    // Twelve over a ceiling of five is three chunks, so the fan-out is real
    // rather than an accidental sequence of one.
    expect(peak).toBeGreaterThan(1);
    expect(
      [...checks.values()].every((c) => c.outcome === "no_live_payment"),
    ).toBe(true);
  });

  it("reports a failed cancel against its own payment and lets the rest through", async () => {
    (cancelRazorpayOrder as Mock).mockImplementation(async (intent: string) => {
      if (intent === "order_1") throw new Error("gateway refused");
      return "no_live_payment";
    });

    const checks = await cancelGatewayIntents([
      { id: "pay_0", paymentIntent: "order_0", paymentGateway: "RAZORPAY" },
      { id: "pay_1", paymentIntent: "order_1", paymentGateway: "RAZORPAY" },
    ]);

    expect(checks.get("pay_0")).toEqual({ outcome: "no_live_payment" });
    // #1861 L2 — a cancel that threw is an unread gateway, not a clear one.
    expect(checks.get("pay_1")).toEqual({
      outcome: "unknown",
      detail: "gateway refused",
    });
  });
});

/**
 * #1464 — a failed gateway cancel must fail the run. #1861 L2 — and it now
 * skips the whole unit: the row stays PENDING (still in the cohort, retried
 * next tick) rather than being expired over money the gateway may hold.
 */
describe("cleanupAbandonedPayments — a failed gateway cancel (#1464)", () => {
  it("skips the unit on a live or unreadable order; only the unreadable one fails the run", async () => {
    (cancelRazorpayOrder as Mock).mockResolvedValueOnce("has_live_payment");
    const live = await cleanupAbandonedPayments();
    expect(live.skippedCount).toBe(1);
    expect(live.errorCount).toBe(0);

    (cancelRazorpayOrder as Mock).mockRejectedValueOnce(
      new Error("gateway refused"),
    );
    const result = await cleanupAbandonedPayments();

    // Neither run touched the database: no expiry, no credits, no release.
    expect(db.$transaction).not.toHaveBeenCalled();
    expect(mockReverse).not.toHaveBeenCalled();
    expect(result.skippedCount).toBe(1);
    // Counted, not just listed: `success` is what the HTTP twin turns into a
    // non-2xx, and the listing alone left the run looking healthy.
    expect(result.errorCount).toBe(1);
    expect(result.success).toBe(false);
    expect(result.errors).toEqual([
      expect.stringContaining("Payment cancellation failed for order_abc"),
    ]);
  });

  it("rotates an unreadable unit behind the cohort so it cannot head-of-line block", async () => {
    (cancelRazorpayOrder as Mock).mockRejectedValueOnce(
      new Error("gateway refused"),
    );

    await cleanupAbandonedPayments();

    expect(db.appointment.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        orderBy: [{ updatedAt: "asc" }, { id: "asc" }],
      }),
    );
    expect(tx.appointment.updateMany).toHaveBeenCalledWith({
      where: { id: "apt_1" },
      data: { updatedAt: expect.any(Date) },
    });
  });

  it("expires a legacy STRIPE row without a gateway call", async () => {
    const appointment = abandonedConsultation();
    appointment.payments[0].paymentGateway = "STRIPE";
    db.appointment.findMany.mockResolvedValue([appointment]);

    const result = await cleanupAbandonedPayments();

    expect(cancelRazorpayOrder).not.toHaveBeenCalled();
    expect(tx.payment.updateMany).toHaveBeenCalledWith(EXPIRE_WHAT_WAS_READ);
    expect(result.errorCount).toBe(0);
    expect(result.success).toBe(true);
  });
});

/**
 * #1761 CodeRabbit — a sibling SUCCEEDED/PENDING payment on the same
 * appointment means the orphan row is not the appointment's alone to tear
 * down; retiring it would still cancel slots another payment is holding.
 */
describe("retireOrphanPendingPayment — multi-payment appointments (#1761)", () => {
  it("skips retirement when the appointment has more than one payment", async () => {
    const appointment = abandonedConsultation();
    appointment.payments.push({
      id: "pay_2",
      userId: "user_1",
      paymentIntent: "order_def",
      paymentGateway: "RAZORPAY",
      paymentStatus: "SUCCEEDED",
      expiresAt: LAPSED_AT,
    });
    db.appointment.findFirst.mockResolvedValue({
      ...appointment,
      _count: { payments: 2 },
    });

    const result = await retireOrphanPendingPayment("pay_1", "order_abc");

    expect(result.outcome).toBe("skipped");
    expect(result.errors[0]).toMatch(/apt_1/);
    expect(result.errors[0]).toMatch(/pay_1/);
    expect(db.$transaction).not.toHaveBeenCalled();
  });
});
