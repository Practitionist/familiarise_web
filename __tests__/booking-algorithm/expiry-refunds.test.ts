/**
 * @jest-environment node
 */
/**
 * PR 2c money fix — the expiry sweep must refund SUCCEEDED payments of
 * expired engagements through the booking front door, and drain the immortal
 * APPROVED-unallocated subscription cohort (audit gaps #1 + #3).
 */

import "./setup";

const refundBookingPayment = jest.fn();
const mockDriveRefundOwed = jest.fn();
const mockApprovedPaymentIds: string[] = [];
jest.mock("../../lib/payments/operations/booking-refund", () => ({
  __esModule: true,
  refundBookingPayment: (...a: unknown[]) =>
    refundBookingPayment(...(a as [never])),
}));

jest.mock("../../lib/payments/operations/refund-owed", () => ({
  ...jest.requireActual("../fixtures/booking-expiry-test-doubles")
    .refundOwedTestModule,
  driveRefundOwed: (...args: unknown[]) => mockDriveRefundOwed(...args),
}));

jest.mock("../../lib/prisma", () => {
  const paymentRows = jest.fn(async (): Promise<{ id: string }[]> => []);
  const {
    bookingExpiryPrismaModels,
    withNoRefundOwedMarker,
    countRefundOwedBatch,
  } = jest.requireActual("../fixtures/booking-expiry-test-doubles");
  const db: Record<string, unknown> = {
    ...bookingExpiryPrismaModels(),
    payment: {
      findMany: paymentRows,
      updateMany: jest.fn(async () => ({ count: 1 })),
    },
    refund: {
      findMany: jest.fn().mockResolvedValue([]),
      findUnique: jest.fn(async () => null),
    },
    // #1775 C-6 — an upsert keyed on transactionId, as the outbox is.
    notificationOutbox: {
      rows: new Map<string, unknown>(),
      upsert: jest.fn(
        async (q: { where: { transactionId: string }; create: unknown }) => {
          const rows = (db.notificationOutbox as { rows: Map<string, unknown> })
            .rows;
          if (!rows.has(q.where.transactionId))
            rows.set(q.where.transactionId, q.create);
          return rows.get(q.where.transactionId);
        },
      ),
    },
    $queryRaw: jest.fn(async (query: { text: string }) => {
      if (
        query.text.includes('WHERE a."subscriptionId" =') &&
        !query.text.includes('p."refundOwedKey" IS NULL')
      )
        return withNoRefundOwedMarker(
          mockApprovedPaymentIds.map((id) => ({ id })),
        );
      if (query.text.includes('JOIN "Subscription"')) return [];
      return withNoRefundOwedMarker(await paymentRows());
    }),
    $executeRaw: jest.fn((query: { values: unknown[] }) =>
      countRefundOwedBatch(query),
    ),
    $disconnect: jest.fn(),
  };
  // The payment-pending arm now expires each request in its own transaction.
  db.$transaction = jest.fn(async (fn: (tx: unknown) => unknown) => fn(db));
  return { __esModule: true, default: db };
});

// #1703 — the nudge pass imports the Novu service and outbox directly; both
// pull @novu/api, whose Request global the jsdom environment lacks.
jest.mock("../../lib/novu/service", () => ({
  notifyUnscheduledSubscriptionNudge: jest.fn().mockResolvedValue({
    success: true,
  }),
}));
jest.mock("../../lib/novu/outbox", () => ({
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
jest.mock("../../lib/email", () => ({
  EMAIL_BUDGET_MS: { JOB: 1 },
  stageUnscheduledSubscriptionNudgeEmail: jest.fn().mockResolvedValue({
    staged: [],
    renderFailures: 0,
  }),
}));

jest.mock("../../lib/cron/with-cron-lock", () => ({
  __esModule: true,
  withCronLock: (
    _key: string,
    _opts: unknown,
    fn: (lease: { signal: AbortSignal }) => unknown,
  ) => fn({ signal: new AbortController().signal }),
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
  (prisma.subscription.findMany as jest.Mock).mockImplementation(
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
    jest.clearAllMocks();
    mockApprovedPaymentIds.length = 0;
    mockDriveRefundOwed.mockResolvedValue({
      kind: "refunded",
      refund: { refundId: "refund-1", amountRefundedPaise: 100 },
    });
    (prisma.consultation.findMany as jest.Mock).mockResolvedValue([]);
    (prisma.subscription.findMany as jest.Mock).mockResolvedValue([]);
    (prisma.appointment.findMany as jest.Mock).mockResolvedValue([]);
  });

  it("refunds SUCCEEDED payments of expired PENDING subscriptions via the front door", async () => {
    const richRow = {
      id: "sub-1",
      requestedAt: new Date("2026-01-01"),
      requestedBy: { user: { name: "Buyer", email: "" } },
      subscriptionPlan: {
        consultantProfile: { user: { name: "Consultant", email: "" } },
      },
    };
    mockSubscriptionExpiryReads([richRow]);
    (prisma.subscription.updateMany as jest.Mock).mockResolvedValue({
      count: 1,
    });
    (prisma.appointment.findMany as unknown as jest.Mock).mockResolvedValue([
      {
        id: "apt-1",
        payment: [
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
        subscriptionPlan: {
          consultantProfile: { user: { name: "C", email: "" } },
        },
      },
    ]);
    (prisma.subscription.updateMany as jest.Mock).mockResolvedValue({
      count: 1,
    });
    (prisma.appointment.findMany as unknown as jest.Mock).mockResolvedValue([
      { id: "apt-1", payment: [{ id: "pay1", paymentStatus: "SUCCEEDED" }] },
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
    (prisma.subscription.updateMany as jest.Mock).mockResolvedValue({
      count: 1,
    });
    (prisma.appointment.findMany as unknown as jest.Mock).mockResolvedValue([
      {
        id: "placeholder",
        payment: [{ id: "pay-paid", paymentStatus: "SUCCEEDED" }],
      },
    ]);
    mockApprovedPaymentIds.push("pay-paid");

    const result = await expireStaleRequests();

    // Cohort filter: APPROVED + stale + zero confirmed slots.
    const cohortCall = (prisma.subscription.findMany as jest.Mock).mock.calls
      .map(([args]) => args)
      .find((args) =>
        (JSON.stringify(args.where.AND) ?? "").includes(
          '"NOT":{"appointment":{"payment":{"some"',
        ),
      );
    expect(JSON.stringify(cohortCall.where.AND)).toContain(
      '"status":"APPROVED"',
    );
    expect(JSON.stringify(cohortCall.where.AND)).toContain("isTentative");
    // Through the CAS helper: the from-set rides the WHERE as a list, and the
    // cohort's own predicate is repeated at write time.
    expect(prisma.subscription.updateMany).toHaveBeenCalledWith(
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
    const cas = (prisma.subscription.updateMany as jest.Mock).mock.calls.find(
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
      subscriptionPlan: {
        consultantProfile: { user: { name: "Consultant", email: "" } },
      },
    };
    mockSubscriptionExpiryReads([readRow]);
    // "sub-latecomer" crosses the 30-day line between the read and the write.
    // A predicate-shaped write would sweep it up; an id-scoped CAS cannot.
    (prisma.subscription.updateMany as jest.Mock).mockImplementation(
      async ({ where }: { where: { id?: string } }) => ({
        count: where.id === "sub-read" ? 1 : 0,
      }),
    );
    (prisma.appointment.findMany as unknown as jest.Mock).mockResolvedValue([
      {
        id: "apt-read",
        payment: [{ id: "pay-read", paymentStatus: "SUCCEEDED" }],
      },
    ]);
    refundBookingPayment.mockResolvedValue({ status: "SUCCEEDED" });

    const result = await expireStaleRequests();

    // Every terminal write names exactly one id from the read set.
    const terminalWrites = (
      prisma.subscription.updateMany as jest.Mock
    ).mock.calls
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
          entity: "SUBSCRIPTION",
          entityId: "sub-read",
          toStatus: AppointmentStatus.EXPIRED,
          reason: expect.stringContaining("PENDING"),
        }),
      }),
    );

    // Refunds are handed the ids the helper transitioned, not the read set.
    expect(prisma.appointment.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { subscriptionId: { in: ["sub-read"] } },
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
        payment?: { some?: { OR?: [{ capturedAt: { lt: Date } }] } };
      };
    }>;
  };
  const paidRow = (live: number) => ({
    id: "sub-paid",
    live,
    capturedAt: new Date(Date.now() - 49 * 60 * 60 * 1000),
    requestedBy: { user: { id: "u-buyer", name: "Buyer" } },
    subscriptionPlan: {
      title: "Mentorship",
      consultantProfile: { user: { id: "u-expert", name: "Expert" } },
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
        where.AND?.[2]?.appointment?.payment?.some?.OR?.[0].capturedAt.lt;
      if (where.status !== "PENDING" || !cutoff) return [];
      return rows.filter((r) => r.live === 0 && r.capturedAt < cutoff);
    };

  beforeEach(() => {
    jest.clearAllMocks();
    (prisma.consultation.findMany as jest.Mock).mockResolvedValue([]);
    (prisma.subscription.updateMany as jest.Mock).mockResolvedValue({
      count: 1,
    });
    (prisma.appointment.findMany as jest.Mock).mockResolvedValue([
      { id: "apt-1", payment: [{ id: "pay-1", paymentStatus: "SUCCEEDED" }] },
    ]);
    (
      prisma as unknown as { payment: { findMany: jest.Mock } }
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
    (prisma.subscription.findMany as jest.Mock).mockImplementation(
      readCohort([paidRow(0)]),
    );
    await expireStaleRequests();

    const cas = (prisma.subscription.updateMany as jest.Mock).mock.calls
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
    (prisma.subscription.findMany as jest.Mock).mockImplementation(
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
    (prisma.subscription.findMany as jest.Mock).mockImplementation(
      readCohort([paidRow(1)]),
    );
    await expireStaleRequests();
    expect(refundBookingPayment).not.toHaveBeenCalled();
  });
});
