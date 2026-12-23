/**
 * @vitest-environment node
 */

/**
 * Trial cancellation must not destroy the payment (#1009).
 *
 * Both cancel paths used to hard-delete the trial's appointment to free the
 * slot. `Payment.appointment` is `onDelete: Cascade`, so after paid trials
 * shipped (#1046) that delete took the payment row with it — no refund, no
 * ledger entry, nothing to reconcile against the gateway.
 *
 * Pinned here:
 *  - the appointment is tombstoned, never deleted, and its slots go with it
 *  - a paid trial refunds through the shared policy engine
 *  - a free trial mints no refund at all
 *  - consultant-initiated cancellation uses the consultant tier, not the
 *    time-based one the consultee gets
 *  - a gateway failure leaves the cancellation standing rather than throwing
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
const mockSlotUpdateMany = vi.hoisted(() => vi.fn());
const mockSlotUpdateManyAndReturn = vi.hoisted(() => vi.fn());
const mockAppointmentUpdateMany = vi.hoisted(() => vi.fn());
const mockAppointmentDelete = vi.hoisted(() => vi.fn());
const mockAppointmentFindUnique = vi.hoisted(() => vi.fn());
const mockPaymentFindFirst = vi.hoisted(() => vi.fn());
const mockRefundPayment = vi.hoisted(() => vi.fn());
const mockCaptureException = vi.hoisted(() => vi.fn());

vi.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: {
    // No dispute on these payments waits for its figure.
    dispute: { findFirst: async () => null },
    $transaction: (fn: (tx: unknown) => unknown) =>
      fn({
        appointmentOccurrence: {
          updateMany: (...a: unknown[]) => mockSlotUpdateMany(...a),
          findMany: vi.fn().mockResolvedValue([]),
          updateManyAndReturn: (...a: unknown[]) =>
            mockSlotUpdateManyAndReturn(...a),
        },
        bookingStatusHistory: {
          create: vi.fn().mockResolvedValue({}),
        },
        appointmentParticipant: {
          updateMany: vi.fn().mockResolvedValue({ count: 1 }),
        },
        appointment: {
          updateMany: (...a: unknown[]) => mockAppointmentUpdateMany(...a),
          delete: (...a: unknown[]) => mockAppointmentDelete(...a),
        },
      }),
    appointment: {
      // The refund context reads the trial's wrapper; the fixtures describe
      // only its policy and sessions.
      findFirst: async (...a: unknown[]) => {
        const row = (await mockAppointmentFindUnique(...a)) as {
          occurrences?: { startsAt: Date; completionStatus?: string }[];
        } | null;
        return (
          row && {
            id: "appt-trial",
            payments: [],
            mentorship: null,
            consultation: null,
            trial: null,
            ...row,
            occurrences: (row.occurrences ?? []).map((o) => ({
              completionStatus: "SCHEDULED",
              isTentative: false,
              ordinal: 1,
              endsAt: new Date(o.startsAt.getTime() + 3_600_000),
              ...o,
            })),
          }
        );
      },
      findUnique: (...a: unknown[]) => mockAppointmentFindUnique(...a),
      delete: (...a: unknown[]) => mockAppointmentDelete(...a),
    },
    // No session of the trial was ever released by a reschedule.
    appointmentOccurrence: { findMany: async () => [] },
    rescheduleRequest: { findMany: async () => [] },
    payment: {
      findFirst: (...a: unknown[]) => mockPaymentFindFirst(...a),
      updateMany: vi.fn().mockResolvedValue({ count: 1 }),
      findUnique: vi.fn().mockResolvedValue({
        id: "pay-1",
        paymentIntent: "pi_test",
        amountPaise: BigInt(100000),
        paymentStatus: "SUCCEEDED",
        deletedAt: null,
      }),
    },
  },
}));

vi.mock("../../lib/payments/operations/booking-refund", () => ({
  refundBookingPayment: (...a: unknown[]) => mockRefundPayment(...a),
}));

vi.mock("../../lib/payments/operations/refund", () => ({
  findDedupedRefund: async () => null,
  RefundGatewayError: class extends Error {},
  RefundValidationError: class extends Error {},
}));

vi.mock("@sentry/core", async () => await import("@sentry/nextjs"));
vi.mock("@sentry/nextjs", () => ({
  captureMessage: undefined,
  captureException: (...a: unknown[]) => mockCaptureException(...a),
}));

import { OccurrenceCompletionStatus } from "@prisma/client";

import {
  quoteTrialRefund,
  refundCancelledTrial,
  softCancelTrialAppointment,
  trialRefundOwed,
} from "../../lib/trials/cancellation";

/** The door's halves: quote and stamp in the cancel commit, then drive. */
async function settleTrial(args: {
  trialId: string;
  appointmentId: string | null;
  paymentId: string | null;
  initiatedByUserId: string;
  isConsultantInitiated: boolean;
}) {
  const quote = await quoteTrialRefund(args);
  const owed = trialRefundOwed({
    trialId: args.trialId,
    quote,
    side: args.isConsultantInitiated ? "consultant" : "consultee",
  });
  return refundCancelledTrial({
    trialId: args.trialId,
    initiatedByUserId: args.initiatedByUserId,
    quote,
    owed,
  });
}

const APPOINTMENT_ID = "appt-1";
const PAYMENT_ID = "pay-1";
const TRIAL_ID = "trial-1";
const USER_ID = "user-1";

/** ₹1,000 trial, sitting well outside any cancellation window. */
const paidTrial = {
  id: PAYMENT_ID,
  amountPaise: BigInt(100_000),
  refunds: [],
  disputes: [],
};

function appointmentStartingInHours(hours: number) {
  return {
    cancellationPolicy: null,
    occurrences: [{ startsAt: new Date(Date.now() + hours * 3_600_000) }],
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  mockSlotUpdateMany.mockResolvedValue({ count: 1 });
  mockSlotUpdateManyAndReturn.mockResolvedValue([
    { id: "s1", appointmentId: APPOINTMENT_ID },
  ]);
  mockAppointmentUpdateMany.mockResolvedValue({ count: 1 });
});

describe("softCancelTrialAppointment", () => {
  it("tombstones the appointment instead of deleting it", async () => {
    await softCancelTrialAppointment(APPOINTMENT_ID);

    // The whole point of #1009: a delete here cascades into Payment.
    expect(mockAppointmentDelete).not.toHaveBeenCalled();

    expect(mockAppointmentUpdateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: APPOINTMENT_ID, deletedAt: null },
        data: { deletedAt: expect.any(Date) },
      }),
    );
  });

  it("cancels and tombstones the slots so they stop reading as live", async () => {
    await softCancelTrialAppointment(APPOINTMENT_ID);

    // Guarded transition (not the old bare updateMany): only live rows move,
    // so a concurrent capture racing the cancel CASes instead of being
    // overwritten — and the move is audited.
    expect(mockSlotUpdateMany).not.toHaveBeenCalled();
    expect(mockSlotUpdateManyAndReturn).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          appointmentId: APPOINTMENT_ID,
          deletedAt: null,
          completionStatus: {
            in: expect.arrayContaining(["SCHEDULED", "RESCHEDULED"]),
          },
        }),
        data: expect.objectContaining({
          completionStatus: OccurrenceCompletionStatus.CANCELLED,
          deletedAt: expect.any(Date),
        }),
      }),
    );
  });
});

describe("refundCancelledTrial", () => {
  it("refunds a paid trial through the policy engine", async () => {
    mockPaymentFindFirst.mockResolvedValue(paidTrial);
    mockAppointmentFindUnique.mockResolvedValue(appointmentStartingInHours(72));
    mockRefundPayment.mockResolvedValue({ amountRefundedPaise: 100_000 });

    const result = await settleTrial({
      trialId: TRIAL_ID,
      appointmentId: APPOINTMENT_ID,
      paymentId: PAYMENT_ID,
      initiatedByUserId: USER_ID,
      isConsultantInitiated: false,
    });

    expect(mockRefundPayment).toHaveBeenCalledWith(
      expect.objectContaining({
        paymentId: PAYMENT_ID,
        initiatedByUserId: USER_ID,
      }),
    );
    expect(result?.amountRefundedPaise).toBe(100_000);
    expect(result?.failed).toBeUndefined();
  });

  it("refunds 100 % when the learner cancels a paid trial with no session yet (#1775 C-11)", async () => {
    mockPaymentFindFirst.mockResolvedValue(paidTrial);
    mockAppointmentFindUnique.mockResolvedValue({
      cancellationPolicy: null,
      occurrences: [],
    });
    mockRefundPayment.mockResolvedValue({ amountRefundedPaise: 100_000 });

    const result = await settleTrial({
      trialId: TRIAL_ID,
      appointmentId: APPOINTMENT_ID,
      paymentId: PAYMENT_ID,
      initiatedByUserId: USER_ID,
      isConsultantInitiated: false,
    });

    expect(result?.refundPct).toBe(100);
    expect(mockRefundPayment).toHaveBeenCalledWith(
      expect.objectContaining({ amountPaise: 100_000 }),
    );
  });

  it("mints no refund for a free trial", async () => {
    // No SUCCEEDED payment with amount > 0 exists for a free trial.
    mockPaymentFindFirst.mockResolvedValue(null);

    const result = await settleTrial({
      trialId: TRIAL_ID,
      appointmentId: APPOINTMENT_ID,
      paymentId: null,
      initiatedByUserId: USER_ID,
      isConsultantInitiated: false,
    });

    expect(result).toBeNull();
    expect(mockRefundPayment).not.toHaveBeenCalled();
  });

  it("gives the consultant tier when the consultant cancels, however late", async () => {
    mockPaymentFindFirst.mockResolvedValue(paidTrial);
    // One hour out — a consultee cancelling this late gets nothing back.
    mockAppointmentFindUnique.mockResolvedValue(appointmentStartingInHours(1));
    mockRefundPayment.mockResolvedValue({ amountRefundedPaise: 100_000 });

    const consultee = await settleTrial({
      trialId: TRIAL_ID,
      appointmentId: APPOINTMENT_ID,
      paymentId: PAYMENT_ID,
      initiatedByUserId: USER_ID,
      isConsultantInitiated: false,
    });

    vi.clearAllMocks();
    mockPaymentFindFirst.mockResolvedValue(paidTrial);
    mockAppointmentFindUnique.mockResolvedValue(appointmentStartingInHours(1));
    mockRefundPayment.mockResolvedValue({ amountRefundedPaise: 100_000 });

    const consultant = await settleTrial({
      trialId: TRIAL_ID,
      appointmentId: APPOINTMENT_ID,
      paymentId: PAYMENT_ID,
      initiatedByUserId: USER_ID,
      isConsultantInitiated: true,
    });

    // The learner is not penalised for a decision that wasn't theirs.
    expect(consultant!.refundPct).toBeGreaterThan(consultee!.refundPct);
  });

  it("clamps to what is still refundable", async () => {
    // The same shape as the cancel route and the seat refund: a percentage of
    // the gross overshoots a payment that has already given some back, the
    // operation rejects the WHOLE request, and the catch turns that into
    // "refunded 0" — so the buyer loses the remainder instead of receiving it.
    mockPaymentFindFirst.mockResolvedValue({
      ...paidTrial,
      refunds: [{ amountPaise: 70_000, status: "SUCCEEDED" }],
    });
    mockAppointmentFindUnique.mockResolvedValue(appointmentStartingInHours(72));
    mockRefundPayment.mockResolvedValue({ amountRefundedPaise: 30_000 });

    const result = await settleTrial({
      trialId: TRIAL_ID,
      appointmentId: APPOINTMENT_ID,
      paymentId: PAYMENT_ID,
      initiatedByUserId: USER_ID,
      isConsultantInitiated: true,
    });

    expect(mockRefundPayment).toHaveBeenCalledWith(
      expect.objectContaining({ amountPaise: 30_000 }),
    );
    expect(result?.amountRefundedPaise).toBe(30_000);
  });

  it("leaves the cancellation standing when the gateway fails", async () => {
    mockPaymentFindFirst.mockResolvedValue(paidTrial);
    mockAppointmentFindUnique.mockResolvedValue(appointmentStartingInHours(72));
    mockRefundPayment.mockRejectedValue(new Error("gateway down"));

    // Must not throw — the trial is already CANCELLED by the time this runs.
    const result = await settleTrial({
      trialId: TRIAL_ID,
      appointmentId: APPOINTMENT_ID,
      paymentId: PAYMENT_ID,
      initiatedByUserId: USER_ID,
      isConsultantInitiated: false,
    });

    expect(result?.failed).toBe(true);
    expect(result?.amountRefundedPaise).toBe(0);
    // A silently swallowed refund failure is how money goes missing unnoticed.
    expect(mockCaptureException).toHaveBeenCalled();
  });

  it("falls back to the appointment's payment when the trial link is unwritten", async () => {
    // The capture webhook writes Trial.paymentId after the Payment row;
    // a cancellation racing that write must still find the money.
    mockPaymentFindFirst.mockResolvedValue(paidTrial);
    mockAppointmentFindUnique.mockResolvedValue(appointmentStartingInHours(72));
    mockRefundPayment.mockResolvedValue({ amountRefundedPaise: 100_000 });

    await settleTrial({
      trialId: TRIAL_ID,
      appointmentId: APPOINTMENT_ID,
      paymentId: null,
      initiatedByUserId: USER_ID,
      isConsultantInitiated: false,
    });

    expect(mockPaymentFindFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ appointmentId: APPOINTMENT_ID }),
      }),
    );
  });
});
