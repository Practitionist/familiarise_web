/**
 * @vitest-environment node
 */

/**
 * A paid consultation parked after a failed restore is cancelled with a full
 * refund once 7 days pass, or 48 h after the released session's original
 * start, whichever is first; the expert takes a strike only when they started
 * the move, and both sides are told.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
const mockTransitionConsultation = vi.hoisted(() =>
  vi.fn(async (..._a: unknown[]) => {}),
);
const mockTransitionOccurrence = vi.hoisted(() =>
  vi.fn(async (..._a: unknown[]) => 1),
);
const mockStamp = vi.hoisted(() =>
  vi.fn(async (_tx: unknown, m: unknown[]) => m.length),
);
const mockDrive = vi.hoisted(() =>
  vi.fn(async function (..._a: unknown[]) {
    return {
      kind: "refunded",
      refund: { refundId: "rf", amountRefundedPaise: 150_000 },
    };
  }),
);
const mockStrike = vi.hoisted(() => vi.fn(async (..._a: unknown[]) => true));
const mockStageNotice = vi.hoisted(() =>
  vi.fn(async function (..._a: unknown[]) {
    return {
      bells: [],
      emails: [],
    };
  }),
);
const mockFindMany = vi.hoisted(() => vi.fn());
const mockPayments = vi.hoisted(() => vi.fn());
const mockTransitionParticipant = vi.hoisted(() =>
  vi.fn(async (..._a: unknown[]) => 1),
);
const mockTx = vi.hoisted(() => ({
  payment: { findMany: (...a: unknown[]) => mockPayments(...a) },
}));

vi.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: {
    consultation: { findMany: (...a: unknown[]) => mockFindMany(...a) },
    $transaction: (fn: (tx: unknown) => unknown) => fn(mockTx),
  },
}));
vi.mock("../../lib/booking/participants", () => ({
  transitionParticipant: (...a: unknown[]) => mockTransitionParticipant(...a),
}));
vi.mock("../../lib/stream/access-revocation", () => ({
  persistSeatRevocation: vi.fn(async () => null),
}));
vi.mock("../../lib/booking/transitions", () => ({
  RESCHEDULE_OPEN_STATUSES: ["PENDING_REVIEW"],
  transitionConsultationRequest: (...a: unknown[]) =>
    mockTransitionConsultation(...a),
  transitionOccurrenceCompletion: (...a: unknown[]) =>
    mockTransitionOccurrence(...a),
}));
vi.mock("../../lib/payments/operations/refund-owed", () => ({
  stampRefundsOwed: (tx: unknown, m: unknown[]) => mockStamp(tx, m),
  driveRefundOwed: (...a: unknown[]) => mockDrive(...a),
}));
vi.mock("../../utils/appointmentlock", () => {
  class AppointmentBusyError extends Error {}
  class BookingLockUnavailableError extends Error {}
  return {
    AppointmentBusyError,
    BookingLockUnavailableError,
    withAppointmentLock: (_id: string, fn: () => unknown) => fn(),
  };
});
vi.mock("../../lib/db/serializable-retry", () => ({
  withSerializableRetry: (fn: () => unknown) => fn(),
}));
vi.mock("../../lib/booking/expert-reliability", () => ({
  recordExpertStrike: (...a: unknown[]) => mockStrike(...a),
}));
vi.mock("../../lib/booking/expiry-notices", () => ({
  stageRequestEndedNotice: (...a: unknown[]) => mockStageNotice(...a),
  attemptStagedRequestExpired: vi.fn(async () => undefined),
}));
vi.mock("../../lib/email", () => ({ EMAIL_BUDGET_MS: { JOB: 5_000 } }));
vi.mock("../../lib/observability/run-failures", () => ({
  createRunFailureReporter: () => ({ add: vi.fn(), flush: vi.fn() }),
}));

import { IllegalTransitionError } from "@/lib/enterprise/transitions";
import {
  agedParkedConsultationWhere,
  cancelAgedParkedConsultations,
} from "@/lib/booking/parked-consultation-sweep";
import { persistSeatRevocation } from "@/lib/stream/access-revocation";

const NOW = new Date("2026-11-09T12:00:00Z");
const HOUR = 3_600_000;

function parkedRow(initiatorRole: "LEARNER" | "EXPERT", n = 1) {
  return {
    id: `c${n}`,
    updatedAt: new Date(NOW.getTime() - 8 * 24 * HOUR + n),
    appointment: {
      id: `appt-${n}`,
      organizationId: null,
      occurrences: [
        { id: "occ-1", startsAt: new Date(NOW.getTime() - 50 * HOUR) },
      ],
      rescheduleRequests: [{ initiatorRole }],
    },
    requestedBy: { user: { id: "u-buyer", name: "Asha" } },
    consultationPlan: {
      title: "Career call",
      expertProfileId: "cp-1",
      expertProfile: { user: { id: "u-expert", name: "Ravi" } },
    },
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  // Pages a test queued but the sweep never read do not leak into the next test.
  mockFindMany.mockReset();
  mockPayments.mockResolvedValue([
    { id: "pay-1", refundOwedKey: null, refundOwedPaise: null },
  ]);
});

describe("the aged-park predicate", () => {
  it("carries the money, status, open-proposal and both deadlines", () => {
    const where = agedParkedConsultationWhere(NOW);
    expect(where.status).toEqual({ in: ["APPROVED"] });
    expect(where.appointment).toMatchObject({
      payments: { some: { paymentStatus: "SUCCEEDED", deletedAt: null } },
    });
    const json = JSON.stringify(where);
    expect(json).toContain(
      '"rescheduleRequests":{"none":{"status":{"in":["PENDING_REVIEW"]}}}',
    );
    // 48 h past the released start, or 7 days past the park.
    expect(json).toContain(new Date(NOW.getTime() - 48 * HOUR).toISOString());
    expect(json).toContain(
      new Date(NOW.getTime() - 7 * 24 * HOUR).toISOString(),
    );
    expect(json).toContain('"none":{"isTentative":false,"deletedAt":null}');
  });
});

describe("cancelAgedParkedConsultations", () => {
  it("cancels with the predicate in the CAS, owes the full balance, and strikes an expert-started move", async () => {
    mockFindMany.mockResolvedValue([parkedRow("EXPERT")]);

    const result = await cancelAgedParkedConsultations({ now: NOW });

    expect(result).toMatchObject({ cancelled: 1, issued: 1, failures: 0 });
    const [, cas] = mockTransitionConsultation.mock.calls[0] as [
      unknown,
      { where: Record<string, unknown>; to: string; fromIn: string[] },
    ];
    expect(cas.to).toBe("CANCELLED");
    expect(cas.fromIn).toEqual(["APPROVED"]);
    expect(cas.where).toEqual({
      id: "c1",
      ...agedParkedConsultationWhere(NOW),
    });
    expect(mockTransitionOccurrence).toHaveBeenCalledWith(
      mockTx,
      expect.objectContaining({
        where: {
          appointmentId: "appt-1",
          completionStatus: "RESCHEDULED",
          deletedAt: null,
        },
        to: "CANCELLED",
        data: { deletedAt: NOW },
      }),
    );
    expect(mockTransitionParticipant).toHaveBeenCalledWith(
      mockTx,
      { appointmentId: "appt-1" },
      "CANCELLED",
    );
    expect(mockStamp.mock.calls[0][1]).toEqual([
      expect.objectContaining({
        paymentId: "pay-1",
        amountPaise: null,
        key: "parked-consultation:c1:pay-1",
      }),
    ]);
    expect(mockStrike).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        expertProfileId: "cp-1",
        cause: "EXPERT_CANCEL",
        occurrenceIds: ["occ-1"],
      }),
    );
    expect(mockStageNotice).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ appointmentId: "appt-1" }),
      {
        recipients: ["u-buyer", "u-expert"],
        attendeeUserIds: ["u-buyer"],
        refundText: expect.any(String),
        refundUserIds: ["u-buyer"],
      },
    );
    expect(mockDrive).toHaveBeenCalledWith(
      expect.objectContaining({ key: "parked-consultation:c1:pay-1" }),
    );
    // The client's Stream access is owed after the commit; the revocation sweep drives it.
    expect(persistSeatRevocation).toHaveBeenCalledWith("appt-1", ["u-buyer"]);
  });

  it("records no strike when the learner started the move", async () => {
    mockFindMany.mockResolvedValue([parkedRow("LEARNER")]);
    await cancelAgedParkedConsultations({ now: NOW });
    expect(mockStrike).not.toHaveBeenCalled();
    expect(mockStamp).toHaveBeenCalled();
  });

  it("drives nothing when the booking moved since the read", async () => {
    mockFindMany.mockResolvedValue([parkedRow("EXPERT")]);
    mockTransitionConsultation.mockRejectedValueOnce(
      new IllegalTransitionError("Consultation", "CANCELLED"),
    );
    const result = await cancelAgedParkedConsultations({ now: NOW });
    expect(result).toMatchObject({ cancelled: 0, issued: 0, errors: [] });
    expect(mockStamp).not.toHaveBeenCalled();
    expect(mockDrive).not.toHaveBeenCalled();
    expect(persistSeatRevocation).not.toHaveBeenCalled();
  });

  it("waits when another door's partial refund already holds the payment", async () => {
    mockFindMany.mockResolvedValue([parkedRow("LEARNER")]);
    mockPayments.mockResolvedValue([
      { id: "pay-1", refundOwedKey: "occ:x:pay:pay-1", refundOwedPaise: 500 },
    ]);
    const result = await cancelAgedParkedConsultations({ now: NOW });
    expect(result.cancelled).toBe(0);
    expect(result.errors).toEqual([
      expect.stringContaining("Parked consultation c1 waits"),
    ]);
    expect(mockDrive).not.toHaveBeenCalled();
  });

  it("pages past rows that wait or fail, so a newer park is still cancelled", async () => {
    const stuck = Array.from({ length: 25 }, (_, i) =>
      parkedRow("LEARNER", i + 1),
    );
    mockFindMany
      .mockResolvedValueOnce(stuck)
      .mockResolvedValueOnce([parkedRow("LEARNER", 26)]);
    // Odd rows throw inside the commit; even rows wait on another door's partial refund.
    mockPayments.mockImplementation(
      async (args: { where: { appointmentId: string } }) => {
        const n = Number(args.where.appointmentId.slice("appt-".length));
        if (n === 26) {
          return [{ id: "pay-1", refundOwedKey: null, refundOwedPaise: null }];
        }
        if (n % 2 === 1) throw new Error("serialization failure");
        return [{ id: "pay-1", refundOwedKey: "occ:x", refundOwedPaise: 500 }];
      },
    );

    const result = await cancelAgedParkedConsultations({ now: NOW });

    expect(result.cancelled).toBe(1);
    expect(mockFindMany).toHaveBeenCalledTimes(2);
    const last = stuck[24];
    expect(mockFindMany.mock.calls[1][0]).toMatchObject({
      where: {
        AND: [
          agedParkedConsultationWhere(NOW),
          {
            OR: [
              { updatedAt: { gt: last.updatedAt } },
              { updatedAt: last.updatedAt, id: { gt: "c25" } },
            ],
          },
        ],
      },
      orderBy: [{ updatedAt: "asc" }, { id: "asc" }],
      take: 25,
    });
    expect(mockDrive).toHaveBeenCalledTimes(1);
    expect(mockDrive).toHaveBeenCalledWith(
      expect.objectContaining({ key: "parked-consultation:c26:pay-1" }),
    );
  });

  it("stops at the cap's cancellations, not counting a row that waits", async () => {
    mockFindMany.mockResolvedValueOnce(
      [1, 2, 3, 4].map((n) => parkedRow("LEARNER", n)),
    );
    mockPayments.mockImplementation(
      async (args: { where: { appointmentId: string } }) =>
        args.where.appointmentId === "appt-1"
          ? [{ id: "pay-1", refundOwedKey: "occ:x", refundOwedPaise: 500 }]
          : [{ id: "pay-1", refundOwedKey: null, refundOwedPaise: null }],
    );

    const result = await cancelAgedParkedConsultations({
      now: NOW,
      maxRows: 2,
    });

    expect(result.cancelled).toBe(2);
    expect(mockTransitionConsultation).toHaveBeenCalledTimes(3);
    expect(
      mockDrive.mock.calls.map(([m]) => (m as { key: string }).key),
    ).toEqual(["parked-consultation:c2:pay-1", "parked-consultation:c3:pay-1"]);
  });

  it("is covered by a full-balance marker another door already holds", async () => {
    mockFindMany.mockResolvedValue([parkedRow("LEARNER")]);
    mockPayments.mockResolvedValue([
      {
        id: "pay-1",
        refundOwedKey: "cancel:appt-1:pay-1",
        refundOwedPaise: null,
      },
    ]);
    const result = await cancelAgedParkedConsultations({ now: NOW });
    expect(result.cancelled).toBe(1);
    expect(mockStamp.mock.calls[0][1]).toEqual([]);
    expect(mockDrive).not.toHaveBeenCalled();
  });
});
