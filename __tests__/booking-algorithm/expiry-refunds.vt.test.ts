/**
 * @vitest-environment node
 */
/**
 * PR 2c money fix — the expiry sweep must refund SUCCEEDED payments of
 * expired engagements through the booking front door, and drain the immortal
 * APPROVED-unallocated subscription cohort (audit gaps #1 + #3).
 */

import { beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import "./setup.vt";

const refundBookingPayment = vi.hoisted(() => vi.fn());
const mockDriveRefundOwed = vi.hoisted(() => vi.fn());
const mockApprovedPaymentIds: string[] = vi.hoisted(() => []);
vi.mock("../../lib/payments/operations/booking-refund", () => ({
  __esModule: true,
  refundBookingPayment: (...a: unknown[]) =>
    refundBookingPayment(...(a as [never])),
}));

vi.mock("../../lib/payments/operations/refund-owed", async () => ({
  ...(
    await vi.importActual<
      typeof import("../fixtures/booking-expiry-test-doubles.vt")
    >("../fixtures/booking-expiry-test-doubles.vt")
  ).refundOwedTestModule,
  driveRefundOwed: (...args: unknown[]) => mockDriveRefundOwed(...args),
}));

vi.mock("../../lib/prisma", async () => {
  const paymentRows = vi.fn(async (): Promise<{ id: string }[]> => []);
  const {
    bookingExpiryPrismaModels,
    withNoRefundOwedMarker,
    countRefundOwedBatch,
  } = await vi.importActual<
    typeof import("../fixtures/booking-expiry-test-doubles.vt")
  >("../fixtures/booking-expiry-test-doubles.vt");
  const db: Record<string, unknown> = {
    ...bookingExpiryPrismaModels(),
    payment: {
      findMany: paymentRows,
      updateMany: vi.fn(async function () {
        return { count: 1 };
      }),
    },
    refund: {
      findMany: vi.fn().mockResolvedValue([]),
      findUnique: vi.fn(async () => null),
    },
    // #1775 C-6 — an upsert keyed on transactionId, as the outbox is.
    notificationOutbox: {
      rows: new Map<string, unknown>(),
      upsert: vi.fn(
        async (q: { where: { transactionId: string }; create: unknown }) => {
          const rows = (db.notificationOutbox as { rows: Map<string, unknown> })
            .rows;
          if (!rows.has(q.where.transactionId))
            rows.set(q.where.transactionId, q.create);
          return rows.get(q.where.transactionId);
        },
      ),
    },
    $queryRaw: vi.fn(async (query: { text: string }) => {
      if (
        query.text.includes('WHERE a."mentorshipId" =') &&
        !query.text.includes('p."refundOwedKey" IS NULL')
      )
        return withNoRefundOwedMarker(
          mockApprovedPaymentIds.map((id) => ({ id })),
        );
      if (query.text.includes('JOIN "Mentorship"')) return [];
      return withNoRefundOwedMarker(await paymentRows());
    }),
    $executeRaw: vi.fn((query: { values: unknown[] }) =>
      countRefundOwedBatch(query),
    ),
    $disconnect: vi.fn(),
  };
  // The payment-pending arm now expires each request in its own transaction.
  db.$transaction = vi.fn(async (fn: (tx: unknown) => unknown) => fn(db));
  return { __esModule: true, default: db };
});

// #1703 — the nudge pass imports the Novu service and outbox directly; both
// pull @novu/api, whose Request global the jsdom environment lacks.
vi.mock("../../lib/novu/service", () => ({
  notifyUnscheduledSubscriptionNudge: vi.fn().mockResolvedValue({
    success: true,
  }),
}));
vi.mock("../../lib/novu/outbox", () => ({
  attemptTrigger: undefined,
  deriveTransactionId: (...parts: unknown[]) => parts.join("|"),
  // The real staging shape: one upsert keyed on the derived transaction id.
  stageTrigger: (args: {
    tx: { notificationOutbox: { upsert: (q: unknown) => unknown } };
    workflowId: string;
    recipients: string[];
    dedupeKey: string;
  }) =>
    args.tx.notificationOutbox.upsert({
      where: {
        transactionId: `${args.workflowId}|${args.recipients.join(",")}|${args.dedupeKey}`,
      },
      create: { recipients: args.recipients },
    }),
}));
vi.mock("../../lib/email", () => ({
  EMAIL_BUDGET_MS: { JOB: 1 },
  stageUnscheduledSubscriptionNudgeEmail: vi.fn().mockResolvedValue({
    staged: [],
    renderFailures: 0,
  }),
}));

vi.mock("../../lib/cron/with-cron-lock", async () => ({
  __esModule: true,
  withCronLock: (
    await vi.importActual<typeof import("../fixtures/lock-mocks.vt")>(
      "../fixtures/lock-mocks.vt",
    )
  ).runWithLease,
}));

import prisma from "../../lib/prisma";
import { expireStaleRequests } from "../../scripts/appointments/expire-stale-requests";
import { AppointmentStatus } from "@prisma/client";

type SubscriptionExpiryRead = {
  where: {
    status?: string;
    updatedAt?: unknown;
    requestedAt?: unknown;
    NOT?: unknown;
    AND?: Array<{ status?: string; updatedAt?: unknown }>;
  };
  select?: Record<string, unknown>;
};

const isIdOnlyProjection = (select: Record<string, unknown> | undefined) =>
  select?.id === true && Object.keys(select).length === 1;

const isApprovedUnallocatedQuery = (where: SubscriptionExpiryRead["where"]) =>
  (where.status === AppointmentStatus.APPROVED && "updatedAt" in where) ||
  where.AND?.some(
    (clause) =>
      clause.status === AppointmentStatus.APPROVED && "updatedAt" in clause,
  ) === true;

function mockSubscriptionExpiryReads(
  pendingRows: unknown[],
  approvedRows: unknown[] = [],
) {
  (prisma.mentorship.findMany as Mock).mockImplementation(
    async ({ where, select }: SubscriptionExpiryRead) => {
      if (isApprovedUnallocatedQuery(where)) {
        return isIdOnlyProjection(select) ? [] : approvedRows;
      }
      return where.status === AppointmentStatus.PENDING &&
        where.requestedAt !== undefined &&
        where.NOT !== undefined
        ? pendingRows
        : [];
    },
  );
}

describe("expiry sweep refunds (PR 2c)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockApprovedPaymentIds.length = 0;
    mockDriveRefundOwed.mockResolvedValue({
      kind: "refunded",
      refund: { refundId: "refund-1", amountRefundedPaise: 100 },
    });
    (prisma.consultation.findMany as Mock).mockResolvedValue([]);
    (prisma.mentorship.findMany as Mock).mockResolvedValue([]);
    (prisma.appointment.findMany as Mock).mockResolvedValue([]);
  });

  it("refunds SUCCEEDED payments of expired PENDING subscriptions via the front door", async () => {
    const richRow = {
      id: "sub-1",
      requestedAt: new Date("2026-01-01"),
      requestedBy: { user: { name: "Buyer", email: "" } },
      mentorshipPlan: {
        expertProfile: { user: { name: "Consultant", email: "" } },
      },
    };
    mockSubscriptionExpiryReads([richRow]);
    (prisma.mentorship.updateMany as Mock).mockResolvedValue({
      count: 1,
    });
    (prisma.appointment.findMany as unknown as Mock).mockResolvedValue([
      {
        id: "apt-1",
        payments: [
          { id: "pay-succeeded", paymentStatus: "SUCCEEDED" },
          { id: "pay-failed", paymentStatus: "FAILED" },
        ],
      },
    ]);
    const result = await expireStaleRequests();

    expect(refundBookingPayment).toHaveBeenCalledTimes(1);
    expect(refundBookingPayment).toHaveBeenCalledWith(
      expect.objectContaining({
        paymentId: "pay-succeeded",
        initiatedByUserId: null,
        reason: expect.stringContaining("expired"),
      }),
    );
    expect(result.refundsIssued).toBe(1);
    expect(result.refundFailures).toBe(0);
  });

  it("counts a front-door refusal as a failure without stalling the sweep", async () => {
    mockSubscriptionExpiryReads([
      {
        id: "sub-1",
        requestedAt: new Date("2026-01-01"),
        requestedBy: { user: { name: "B", email: "" } },
        mentorshipPlan: {
          expertProfile: { user: { name: "C", email: "" } },
        },
      },
    ]);
    (prisma.mentorship.updateMany as Mock).mockResolvedValue({
      count: 1,
    });
    (prisma.appointment.findMany as unknown as Mock).mockResolvedValue([
      { id: "apt-1", payments: [{ id: "pay1", paymentStatus: "SUCCEEDED" }] },
    ]);
    refundBookingPayment.mockRejectedValue(
      new Error("REFUND_FRONT_DOOR_REFUSAL"),
    );

    const result = await expireStaleRequests();

    expect(result.refundsIssued).toBe(0);
    expect(result.refundFailures).toBe(1);
    expect(result.errors.join("; ")).toContain("Refund failed");
  });

  it("drains the immortal APPROVED-unallocated cohort (zero live confirmed slots)", async () => {
    mockSubscriptionExpiryReads([], [{ id: "sub-immortal" }]);
    (prisma.mentorship.updateMany as Mock).mockResolvedValue({
      count: 1,
    });
    (prisma.appointment.findMany as unknown as Mock).mockResolvedValue([
      {
        id: "placeholder",
        payments: [{ id: "pay-paid", paymentStatus: "SUCCEEDED" }],
      },
    ]);
    mockApprovedPaymentIds.push("pay-paid");

    const result = await expireStaleRequests();

    // Cohort filter: APPROVED + stale + zero confirmed slots.
    const cohortCall = (prisma.mentorship.findMany as Mock).mock.calls
      .map(([args]) => args)
      .find((args) =>
        (JSON.stringify(args.where.AND) ?? "").includes(
          '"NOT":{"appointment":{"payments":{"some"',
        ),
      );
    expect(JSON.stringify(cohortCall.where.AND)).toContain(
      '"status":"APPROVED"',
    );
    expect(JSON.stringify(cohortCall.where.AND)).toContain("isTentative");
    // Through the CAS helper: the from-set rides the WHERE as a list, and the
    // cohort's own predicate is repeated at write time.
    expect(prisma.mentorship.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          id: "sub-immortal",
          status: { in: [AppointmentStatus.APPROVED] },
          AND: expect.anything(),
        }),
        data: { status: "EXPIRED" },
      }),
    );
    // Only a plan that never had a confirmed session and has nothing open.
    const cas = (prisma.mentorship.updateMany as Mock).mock.calls.find(
      ([args]) => args.where.id === "sub-immortal",
    )?.[0];
    const guards = JSON.stringify(cas?.where.AND);
    expect(guards).toContain(
      '"NOT":{"appointment":{"OR":[{"occurrences":{"some":{"isTentative":false}}},{"rescheduleRequests":{"some":{}}}]}}',
    );
    expect(guards).toContain('"rescheduleRequests":{"none":{"status":{"in":');
    expect(JSON.stringify(cohortCall.where.AND)).toContain(guards);
    expect(result.subscriptionsExpired).toBe(1);
    expect(result.refundsIssued).toBe(1);
    expect(mockDriveRefundOwed).toHaveBeenCalledWith(
      expect.objectContaining({
        paymentId: "pay-paid",
        amountPaise: null,
        key: expect.stringContaining("approved-unallocated"),
      }),
    );
  });

  /**
   * #1423 — the PENDING arm re-ran the 30-day predicate in the write instead
   * of naming the rows it had read, so the expired set and the refunded set
   * could diverge: a subscription that crossed the cutoff between the two
   * statements was expired without a refund and without an audit row, and the
   * next run (which reads PENDING only) never saw it again.
   */
  it("expires only the rows it read, and every expired row gets history and a refund", async () => {
    const readRow = {
      id: "sub-read",
      requestedAt: new Date("2026-01-01"),
      requestedBy: { user: { name: "Buyer", email: "" } },
      mentorshipPlan: {
        expertProfile: { user: { name: "Consultant", email: "" } },
      },
    };
    mockSubscriptionExpiryReads([readRow]);
    // "sub-latecomer" crosses the 30-day line between the read and the write.
    // A predicate-shaped write would sweep it up; an id-scoped CAS cannot.
    (prisma.mentorship.updateMany as Mock).mockImplementation(async function ({
      where,
    }: {
      where: { id?: string };
    }) {
      return {
        count: where.id === "sub-read" ? 1 : 0,
      };
    });
    (prisma.appointment.findMany as unknown as Mock).mockResolvedValue([
      {
        id: "apt-read",
        payments: [{ id: "pay-read", paymentStatus: "SUCCEEDED" }],
      },
    ]);
    refundBookingPayment.mockResolvedValue({ status: "SUCCEEDED" });

    const result = await expireStaleRequests();

    // Every terminal write names exactly one id from the read set.
    const terminalWrites = (prisma.mentorship.updateMany as Mock).mock.calls
      .map(([args]) => args)
      .filter((args) => args?.data?.status === AppointmentStatus.EXPIRED);
    expect(terminalWrites).toHaveLength(1);
    expect(terminalWrites[0].where.id).toBe("sub-read");
    expect(terminalWrites[0].where.status).toEqual({
      in: [AppointmentStatus.PENDING],
    });

    // The CAS helper wrote the audit row the bulk update never did.
    expect(prisma.bookingStatusHistory.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          entity: "MENTORSHIP",
          entityId: "sub-read",
          toStatus: AppointmentStatus.EXPIRED,
          reason: expect.stringContaining("PENDING"),
        }),
      }),
    );

    // Refunds are handed the ids the helper transitioned, not the read set.
    expect(prisma.appointment.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { mentorshipId: { in: ["sub-read"] } },
      }),
    );
    expect(refundBookingPayment).toHaveBeenCalledTimes(1);
    expect(result.subscriptionsExpired).toBe(1);
    expect(result.refundsIssued).toBe(1);
  });
});

/**
 * #1775 C-3 — a paid plan the consultant never allocated within 48 h of the
 * capture expires (UNALLOCATED_48H) and is refunded in full. The mocked read
 * honours the cohort's live-session and capture-clock predicates.
 */
describe("paid plan unallocated for 48 h (#1775 C-3)", () => {
  type CohortWhere = {
    status?: string;
    AND?: Array<{
      appointment?: {
        payments?: { some?: { OR?: [{ capturedAt: { lt: Date } }] } };
      };
    }>;
  };
  const paidRow = (live: number) => ({
    id: "sub-paid",
    live,
    capturedAt: new Date(Date.now() - 49 * 60 * 60 * 1000),
    requestedBy: { user: { id: "u-buyer", name: "Buyer" } },
    mentorshipPlan: {
      title: "Mentorship",
      expertProfile: { user: { id: "u-expert", name: "Expert" } },
    },
    appointment: { id: "apt-1", organizationId: null, occurrences: [] },
  });
  const readCohort =
    (rows: ReturnType<typeof paidRow>[]) =>
    async ({ where }: { where: CohortWhere }) => {
      // POSITION, and it must stay that way: the cohort's AND list is
      // [NO_LIVE_SESSION, noLiveProposal(), paidCapturedBefore, NO_UNPLACED_SLOT].
      // #1846 appended the rescheduled-slot guard LAST, at [3], precisely so
      // this index keeps pointing at the capture clock. Insert it anywhere else
      // and this read silently yields `undefined`, `readCohort` returns [] for
      // every row, and the whole suite passes while asserting nothing — the
      // failure mode a positional read invites and the reason the sweep's own
      // comment says "narrowest guard last".
      const cutoff =
        where.AND?.[2]?.appointment?.payments?.some?.OR?.[0].capturedAt.lt;
      if (where.status !== "PENDING" || !cutoff) return [];
      return rows.filter((r) => r.live === 0 && r.capturedAt < cutoff);
    };

  beforeEach(() => {
    vi.clearAllMocks();
    (prisma.consultation.findMany as Mock).mockResolvedValue([]);
    (prisma.mentorship.updateMany as Mock).mockResolvedValue({
      count: 1,
    });
    (prisma.appointment.findMany as Mock).mockResolvedValue([
      { id: "apt-1", payments: [{ id: "pay-1", paymentStatus: "SUCCEEDED" }] },
    ]);
    (
      prisma as unknown as { payment: { findMany: Mock } }
    ).payment.findMany.mockResolvedValue([
      {
        id: "pay-1",
        refundOwedKey: "sub-unalloc:pay-1",
        refundOwedPaise: null,
        refundOwedReason: "UNALLOCATED_48H",
        refundOwedAttempts: 0,
      },
    ]);
  });

  it("expires with the money predicate in the CAS and refunds in full", async () => {
    mockApprovedPaymentIds.push("pay-1");
    (prisma.mentorship.findMany as Mock).mockImplementation(
      readCohort([paidRow(0)]),
    );
    await expireStaleRequests();

    const cas = (prisma.mentorship.updateMany as Mock).mock.calls
      .map(([args]) => args)
      .find((args) => args.where.id === "sub-paid");
    expect(cas.where.status).toEqual({ in: [AppointmentStatus.PENDING] });
    expect(JSON.stringify(cas.where)).toContain('"paymentStatus":"SUCCEEDED"');
    expect(mockDriveRefundOwed).toHaveBeenCalledWith(
      expect.objectContaining({
        paymentId: "pay-1",
        key: "sub-unalloc:pay-1",
      }),
    );
  });

  it("stages one bell to both parties, however often the sweep stages it (#1775 C-6)", async () => {
    const outbox = (
      prisma as unknown as {
        notificationOutbox: { rows: Map<string, { recipients: string[] }> };
      }
    ).notificationOutbox;
    outbox.rows.clear();
    (prisma.mentorship.findMany as Mock).mockImplementation(
      readCohort([paidRow(0)]),
    );
    await expireStaleRequests();
    await expireStaleRequests();
    expect(outbox.rows.size).toBe(1);
    expect([...outbox.rows.values()][0].recipients).toEqual([
      "u-buyer",
      "u-expert",
    ]);
  });

  it("leaves a plan with one live session alone", async () => {
    (prisma.mentorship.findMany as Mock).mockImplementation(
      readCohort([paidRow(1)]),
    );
    await expireStaleRequests();
    expect(refundBookingPayment).not.toHaveBeenCalled();
  });
});
