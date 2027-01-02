/**
 * @vitest-environment node
 */

// A refund a door owes is a marker on the payment: stamped in the door's
// commit, driven under its own key after it, and drained by the retry sweep.
// The fake keeps payments and refunds in memory so the drive, the whole-event
// bite and the sweep all read the same state.

import {
  beforeEach,
  describe,
  expect,
  it,
  onTestFinished,
  type Mock,
  vi,
} from "vitest";
type Row = {
  id: string;
  amountPaise: number;
  paymentIntent: string;
  refundOwedKey: string | null;
  refundOwedPaise: number | null;
  refundOwedReason: string | null;
  refundOwedAt: Date | null;
  refundOwedAttempts: number;
  refundOwedNextAt: Date | null;
  disputed: boolean;
  /** A dispute settled against the platform with no figure recorded yet. */
  awaitsFigure: boolean;
  /** What the bank took on a lost dispute with its figure recorded. */
  bankReturnedPaise: number;
  /** The mentorship the payment bought. */
  appointment?: { mentorship: { status: string } };
};
type RefundRow = {
  id: string;
  paymentId: string;
  dedupeKey: string | null;
  amountPaise: number;
  status: "SUCCEEDED" | "PENDING" | "FAILED";
  failedNotifiedAt?: Date | null;
  createdAt?: Date;
  refundId?: string | null;
};

const mockRows = vi.hoisted(() => new Map<string, Row>());
const mockRefunds: RefundRow[] = vi.hoisted(() => []);
const mockRefundBookingPayment = vi.hoisted(() => vi.fn());
const mockRecordSystemError = vi.hoisted(() => vi.fn(async () => undefined));
const mockRecordSystemEvent = vi.hoisted(() => vi.fn(async () => undefined));
const mockFindings: Array<Record<string, unknown>> = vi.hoisted(() => []);

const longAgo = vi.hoisted(() => () => new Date(Date.now() - 7 * 60 * 60_000));
/** The marker's backoff ran out. */
const elapse = (id: string) => {
  mockRows.get(id)!.refundOwedNextAt = new Date(Date.now() - 1);
};

function seat(id: string, amount: number, paymentIntent = `order_${id}`): Row {
  const row: Row = {
    id,
    amountPaise: amount,
    paymentIntent,
    refundOwedKey: null,
    refundOwedPaise: null,
    refundOwedReason: null,
    refundOwedAt: null,
    refundOwedAttempts: 0,
    refundOwedNextAt: null,
    disputed: false,
    awaitsFigure: false,
    bankReturnedPaise: 0,
  };
  mockRows.set(id, row);
  return row;
}

type Where = Record<string, unknown> & {
  id?: string | { in: string[] };
  refundOwedKey?: string | null | { not: null };
  refundOwedAttempts?: number | { lt: number };
  OR?: { refundOwedNextAt: null | { lte: Date } }[];
  refundOwedAt?: { lt: Date };
  refundOwedPaise?: number | null;
  disputes?: unknown;
  refunds?: unknown;
  description?: unknown;
};

function matches(row: Row, where: Where): boolean {
  if (where.description) return false;
  if (typeof where.id === "string" && row.id !== where.id) return false;
  if (where.id && typeof where.id === "object" && !where.id.in.includes(row.id))
    return false;
  if (where.refundOwedKey === null && row.refundOwedKey !== null) return false;
  if (
    typeof where.refundOwedKey === "string" &&
    row.refundOwedKey !== where.refundOwedKey
  )
    return false;
  if (
    where.refundOwedKey &&
    typeof where.refundOwedKey === "object" &&
    !row.refundOwedKey
  )
    return false;
  const attempts = where.refundOwedAttempts;
  if (typeof attempts === "number" && row.refundOwedAttempts !== attempts)
    return false;
  if (
    attempts &&
    typeof attempts === "object" &&
    row.refundOwedAttempts >= attempts.lt
  )
    return false;
  // The sweep's backoff claim: no next-drive time, or one already passed.
  const due = (c: { refundOwedNextAt: null | { lte: Date } }) =>
    c.refundOwedNextAt === null
      ? row.refundOwedNextAt === null
      : row.refundOwedNextAt !== null &&
        row.refundOwedNextAt <= c.refundOwedNextAt.lte;
  if (where.OR && !where.OR.some(due)) return false;
  if (
    where.refundOwedAt &&
    !(row.refundOwedAt && row.refundOwedAt < where.refundOwedAt.lt)
  )
    return false;
  if (
    "refundOwedPaise" in where &&
    row.refundOwedPaise !== where.refundOwedPaise
  )
    return false;
  if (where.disputes && row.disputed) return false;
  // The owed cohort leaves a payment with a PENDING refund to reconcile.
  if (
    where.refunds &&
    mockRefunds.some((r) => r.paymentId === row.id && r.status === "PENDING")
  )
    return false;
  return true;
}

const view = vi.hoisted(() => (row: Row) => ({
  ...row,
  refunds: mockRefunds
    .filter((r) => r.paymentId === row.id)
    .map((r) => ({ amountPaise: r.amountPaise, status: r.status })),
  disputes:
    row.bankReturnedPaise > 0
      ? [
          {
            status: "LOST",
            amountPaise: row.bankReturnedPaise,
            deductedAmountPaise: row.bankReturnedPaise,
          },
        ]
      : [],
}));

const mockDb = await vi.hoisted(async () => {
  const { memTable } = await import("../fixtures/mem-db");
  return {
    payment: {
      // A snapshot, as Prisma returns: a later write does not change what was read.
      findUnique: vi.fn(async ({ where }: { where: { id: string } }) => {
        const row = mockRows.get(where.id);
        return row ? view(row) : null;
      }),
      findMany: vi.fn(
        async ({ where, take }: { where: Where; take?: number }) =>
          [...mockRows.values()]
            .filter((r) => matches(r, where))
            .slice(0, take)
            .map(view),
      ),
      updateMany: vi.fn(
        async ({ where, data }: { where: Where; data: Partial<Row> }) => {
          const hit = [...mockRows.values()].filter((r) => matches(r, where));
          for (const r of hit) Object.assign(r, data);
          return { count: hit.length };
        },
      ),
    },
    dispute: {
      findMany: vi.fn(async () =>
        [...mockRows.values()]
          .filter((r) => r.disputed)
          .map((r) => ({ paymentId: r.id, status: "UNDER_REVIEW" })),
      ),
      findFirst: vi.fn(async ({ where }: { where: { paymentId: string } }) =>
        mockRows.get(where.paymentId)?.awaitsFigure
          ? { id: "dsp_row_1" }
          : null,
      ),
    },
    refund: {
      // Credit-seat claims read nothing; the failed-refund notifier reads FAILED rows.
      findMany: vi.fn(async ({ where }: { where: { status?: unknown } }) =>
        where.status === "FAILED"
          ? mockRefunds
              .filter((r) => r.status === "FAILED" && !r.failedNotifiedAt)
              .map((r) => ({
                ...r,
                metadata: null,
                failureReason: null,
                failedAt: null,
                payment: { userId: "payer", organizationId: null },
              }))
          : [],
      ),
      // With its payment and every refund of it, newest last, as the failed-refund notice reads it.
      findUnique: vi.fn(
        async ({
          where,
          select,
        }: {
          where: { dedupeKey?: string; id?: string };
          select?: { payment?: unknown };
        }) => {
          const row = mockRefunds.find((x) =>
            where.id ? x.id === where.id : x.dedupeKey === where.dedupeKey,
          );
          if (!row || !select?.payment) return row ?? null;
          const dated = mockRefunds.map((r, i) => ({
            createdAt: new Date(Date.now() + i),
            purpose: null,
            metadata: null,
            ...r,
          }));
          const payment = mockRows.get(row.paymentId)!;
          return {
            ...dated.find((r) => r.id === row.id),
            reason: null,
            payment: {
              ...view(payment),
              description: null,
              refunds: dated.filter((r) => r.paymentId === row.paymentId),
            },
          };
        },
      ),
      updateMany: vi.fn(
        async ({
          where,
          data,
        }: {
          where: { id: string };
          data: { failedNotifiedAt?: Date };
        }) => {
          const r = mockRefunds.find((x) => x.id === where.id);
          if (r && data.failedNotifiedAt)
            r.failedNotifiedAt = data.failedNotifiedAt;
          return { count: r ? 1 : 0 };
        },
      ),
    },
    // One tenured payee waiting on the stamp (no new-expert days).
    expertEarnings: {
      updateMany: vi.fn(async function () {
        return { count: 1 };
      }),
      findMany: vi.fn(async () => [{ expertProfileId: "cp-1" }]),
      findFirst: vi.fn(async function () {
        return { createdAt: new Date(0) };
      }),
      aggregate: vi.fn(async function () {
        return {
          _sum: { expertSharePaise: 9e9, refundedSharePaise: 0 },
        };
      }),
    },
    // The owed-refund stamp cancels the unsent payouts that batched the payment's earnings; none here.
    organizationEarnings: {
      findMany: vi.fn(async () => []),
      updateMany: vi.fn(async function () {
        return { count: 0 };
      }),
    },
    referralCreditUsage: {
      findMany: vi.fn(async () => []),
      aggregate: vi.fn(async () => ({ _sum: { amountPaise: null } })),
    },
    // Every seated payment still holds a live seat.
    appointmentParticipant: {
      findMany: vi.fn(async () =>
        [...mockRows.values()].map((r) => ({ userId: "u", paymentId: r.id })),
      ),
    },
    // No top-up was recorded behind another door's refund; the row-failure findings land here.
    systemEvent: memTable(mockFindings, "event"),
    // The payment row lock.
    $queryRaw: vi.fn(async () => []),
    // The batched stamp: one statement whose values are [ids, keys, owed, reasons].
    $executeRaw: vi.fn(async (sql: { values?: unknown[] }) => {
      // The row-failure claim's advisory lock is a bare template, with no values list.
      if (!Array.isArray(sql.values)) return 1;
      const [ids, keys, owed, reasons] = sql.values as [
        string[],
        string[],
        (number | null)[],
        string[],
      ];
      let count = 0;
      ids.forEach((id, i) => {
        const r = mockRows.get(id);
        if (!r || r.refundOwedKey) return;
        Object.assign(r, {
          refundOwedKey: keys[i],
          refundOwedPaise: owed[i],
          refundOwedReason: reasons[i],
          refundOwedAt: longAgo(),
        });
        count += 1;
      });
      return count;
    }),
    // A throw puts every payment row back, as a rolled-back transaction does.
    $transaction: vi.fn(
      async (fn: (tx: unknown) => unknown): Promise<unknown> => {
        const before = [...mockRows].map(
          ([id, row]) => [id, { ...row }] as const,
        );
        try {
          return await fn(mockDb);
        } catch (error) {
          for (const [id, row] of before) Object.assign(mockRows.get(id)!, row);
          throw error;
        }
      },
    ),
  };
});

vi.mock("../../lib/prisma", () => ({
  __esModule: true,
  get default() {
    return mockDb;
  },
}));
vi.mock("../../lib/payments/operations/booking-refund", () => ({
  refundBookingPayment: (input: unknown) => mockRefundBookingPayment(input),
}));
vi.mock("../../lib/payments/operations/refund", () => {
  class RefundValidationError extends Error {
    constructor(
      message: string,
      readonly code: string,
    ) {
      super(message);
    }
  }
  return {
    RefundValidationError,
    RefundGatewayError: class extends Error {
      constructor(
        message: string,
        readonly gatewayCode?: string,
        readonly refundRowId?: string,
      ) {
        super(message);
      }
    },
    findDedupedRefund: async (key: string) => {
      const r = mockRefunds.find(
        (x) => x.dedupeKey === key && x.status !== "FAILED",
      );
      return r
        ? {
            refundId: r.id,
            amountRefundedPaise: r.amountPaise,
            status: "SUCCEEDED",
          }
        : null;
    },
  };
});
vi.mock("../../lib/enterprise/system-events", () => ({
  recordSystemError: (...a: unknown[]) => mockRecordSystemError(...(a as [])),
  recordSystemErrorSafe: (...a: unknown[]) =>
    mockRecordSystemError(...(a as [])),
  recordSystemEvent: (...a: unknown[]) => mockRecordSystemEvent(...(a as [])),
  insertSystemEventsTx: (
    tx: { systemEvent: { createMany: (a: unknown) => Promise<unknown> } },
    events: unknown[],
  ) => tx.systemEvent.createMany({ data: events }),
  emitSystemEventsTelemetry: () => {},
}));
vi.mock("../../lib/observability/report", () => ({
  reportSentryError: vi.fn(),
  reportSentryMessage: vi.fn(),
  reportSentryMessageDelivered: vi.fn(async () => "accepted"),
}));
vi.mock("../../lib/cron/with-cron-lock", async () => ({
  LONG_JOB_TTL_MS: undefined,
  withCronLock: (
    await vi.importActual<typeof import("../fixtures/lock-mocks")>(
      "../fixtures/lock-mocks",
    )
  ).runWithLease,
}));
const mockSendRefundFailedEmail = vi.hoisted(() => vi.fn(async () => []));
vi.mock("../../lib/payments", () => ({
  getRefund: vi.fn(),
  listRefunds: vi.fn(),
}));
vi.mock("../../lib/novu/service", () => ({
  notifyRefundFailed: vi.fn(async () => undefined),
  notifyRefundProcessed: vi.fn(async () => undefined),
}));
vi.mock("../../lib/email", () => ({
  stageRefundFailedEmail: (...a: unknown[]) =>
    mockSendRefundFailedEmail(...(a as [])),
  stageRefundProcessedEmail: vi.fn(async () => []),
  prepareRefundFailedEmail: vi.fn(async () => null),
  prepareRefundProcessedEmail: vi.fn(async () => null),
  EMAIL_BUDGET_MS: { JOB: 1, REQUEST: 1 },
  MONEY_EMAIL_TYPES: { REFUND_FAILED: "REFUND_FAILED" },
}));
vi.mock("../../lib/payments/webhooks/handlers", () => ({
  releaseBlockedBookingHold: vi.fn(),
  settleAutoRefundMarker: vi.fn(),
}));

import {
  refundWholeEventPayments,
  stampWholeEventRefundsOwed,
} from "../../lib/payments/operations/event-refunds";
import type { Tx } from "../../lib/prisma";
import {
  claimOwedMarker,
  driveRefundOwed,
  failRefund,
  netOwedOfDisputeReturn,
  makeOwedRefundDue,
  refuseIfOwedAlreadySent,
  settleOwedByHand,
} from "../../lib/payments/operations/refund-owed";
import { retryAutoRefunds } from "../../scripts/payments/retry-auto-refunds";
import {
  applyErrorBudget,
  resetSentryBudgetState,
} from "../../sentry.shared.config";
// The mocked modules, read as synchronously as the tests read them.
import * as reportModule from "../../lib/observability/report";
import * as refundModule from "../../lib/payments/operations/refund";
import { notifyFailedRefunds } from "../../scripts/refunds/reconcile-pending-refunds";

/** The front door: one Refund per key, and a drive only while its marker holds. */
function settles() {
  mockRefundBookingPayment.mockImplementation(
    async (input: {
      paymentId: string;
      amountPaise?: number;
      dedupeKey: string;
      owedMarker?: { key: string; amountPaise: number | null };
    }) => {
      const row = mockRows.get(input.paymentId)!;
      const held = input.owedMarker;
      if (held) {
        const { RefundValidationError } = refundModule as unknown as {
          RefundValidationError: new (message: string, code: string) => Error;
        };
        if (row.refundOwedKey !== held.key)
          throw new RefundValidationError("gone", "OWED_MARKER_SETTLED");
        if (row.refundOwedPaise !== held.amountPaise)
          throw new RefundValidationError("changed", "OWED_MARKER_CHANGED");
      }
      const amountPaise = input.amountPaise ?? row.amountPaise;
      const refund = {
        id: `rf_${mockRefunds.length + 1}`,
        paymentId: row.id,
        dedupeKey: input.dedupeKey,
        amountPaise,
        status: "SUCCEEDED" as const,
      };
      mockRefunds.push(refund);
      return {
        refundId: refund.id,
        amountRefundedPaise: amountPaise,
        rail: "GATEWAY",
      };
    },
  );
}

beforeEach(() => {
  mockRows.clear();
  mockRefunds.length = 0;
  mockRefundBookingPayment.mockReset();
  mockRecordSystemError.mockClear();
  mockRecordSystemEvent.mockClear();
  settles();
});

const marker = (id: string, amountPaise: number | null) => {
  const r = mockRows.get(id)!;
  Object.assign(r, {
    refundOwedKey: `cancel:appt:${id}`,
    refundOwedPaise: amountPaise,
    refundOwedReason: "cancellation",
    refundOwedAt: longAgo(),
  });
  return {
    paymentId: id,
    amountPaise,
    key: `cancel:appt:${id}`,
    reason: "cancellation",
  };
};

describe("driveRefundOwed", () => {
  it("keeps the seat of a class that is over while part of the payment stays, as an incident does; a cancel's ends it", async () => {
    const policyOf = async (key: string) => {
      seat("p1", 10_000);
      mockRefundBookingPayment.mockClear();
      await driveRefundOwed({ ...marker("p1", 2_000), key });
      const [input] = mockRefundBookingPayment.mock.calls[0];
      return (input as { keepSeatIfPartial?: boolean }).keepSeatIfPartial;
    };
    await expect(policyOf("class-end:c1:pay:p1")).resolves.toBe(true);
    await expect(policyOf("event-cancel:c1:pay:p1")).resolves.toBeUndefined();
  });

  it("refunds under the marker's key and clears it; a repeat is a dedupe no-op", async () => {
    seat("p1", 10_000);
    const owed = marker("p1", 5_000);

    expect((await driveRefundOwed(owed)).kind).toBe("refunded");
    expect(mockRefundBookingPayment).toHaveBeenCalledWith(
      expect.objectContaining({
        amountPaise: 5_000,
        dedupeKey: "cancel:appt:p1",
      }),
    );
    expect(mockRows.get("p1")!.refundOwedKey).toBeNull();

    expect((await driveRefundOwed(owed)).kind).toBe("replayed");
    expect(mockRefunds).toHaveLength(1);
  });

  it("restores a credits-rail marker in full, with no amount", async () => {
    seat("p1", 0, "free_abc");
    await driveRefundOwed(marker("p1", null));
    expect(mockRefundBookingPayment.mock.calls[0][0]).not.toHaveProperty(
      "amountPaise",
    );
  });

  it("keeps a failed drive's marker, counts it, and pages once at the cap", async () => {
    seat("p1", 10_000);
    mockRefundBookingPayment.mockRejectedValue(new Error("gateway 503"));
    const owed = marker("p1", 5_000);
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const outcome = await driveRefundOwed({ ...owed, attempts: attempt });
      expect(outcome.kind).toBe("failed");
    }
    expect(mockRows.get("p1")!.refundOwedKey).toBe("cancel:appt:p1");
    expect(mockRows.get("p1")!.refundOwedAttempts).toBe(3);
    expect(mockRecordSystemError).toHaveBeenCalledTimes(1);
  });

  it("spends no attempt on an ambiguous gateway error whose refund is still PENDING", async () => {
    seat("p1", 10_000);
    const owed = marker("p1", 5_000);
    mockRows.get("p1")!.refundOwedAttempts = 2;
    const { RefundGatewayError } = refundModule as unknown as {
      RefundGatewayError: new (
        message: string,
        gatewayCode?: string,
        refundRowId?: string,
      ) => Error;
    };
    mockRefundBookingPayment.mockImplementationOnce(
      async (input: { paymentId: string; dedupeKey: string }) => {
        mockRefunds.push({
          id: "rf_ambiguous",
          paymentId: input.paymentId,
          dedupeKey: input.dedupeKey,
          amountPaise: 5_000,
          status: "PENDING",
        });
        throw new RefundGatewayError("timeout", undefined, "rf_ambiguous");
      },
    );

    const outcome = await driveRefundOwed({ ...owed, attempts: 2 });
    expect(outcome).toEqual({
      kind: "refunded",
      refund: {
        refundId: "rf_ambiguous",
        amountRefundedPaise: 5_000,
        status: "PENDING",
      },
    });
    expect(mockRows.get("p1")).toMatchObject({
      refundOwedKey: "cancel:appt:p1",
      refundOwedAttempts: 2,
    });
    expect(mockRecordSystemError).not.toHaveBeenCalled();
  });
});

describe("a drive whose own refund is still PENDING", () => {
  it("spends no attempt when the settle fails after the gateway took the refund", async () => {
    seat("p1", 10_000);
    const owed = marker("p1", 5_000);
    mockRows.get("p1")!.refundOwedAttempts = 2;
    mockRefundBookingPayment.mockImplementationOnce(
      async (input: { paymentId: string; dedupeKey: string }) => {
        // The gateway accepted it; the settling transaction then failed.
        mockRefunds.push({
          id: "rf_taken",
          paymentId: input.paymentId,
          dedupeKey: input.dedupeKey,
          amountPaise: 5_000,
          status: "PENDING",
        });
        throw new Error("cascade transaction failed");
      },
    );

    expect(await driveRefundOwed({ ...owed, attempts: 2 })).toMatchObject({
      kind: "refunded",
      refund: { refundId: "rf_taken", status: "PENDING" },
    });
    expect(mockRows.get("p1")!.refundOwedAttempts).toBe(2);
    expect(mockRecordSystemError).not.toHaveBeenCalled();
  });

  it("does not take another payment's PENDING refund under the same key as its own", async () => {
    seat("p1", 10_000);
    const owed = marker("p1", 5_000);
    // An incident key names no payment: a sibling payment's refund took it while this drive ran.
    mockRefundBookingPayment.mockImplementationOnce(async () => {
      mockRefunds.push({
        id: "rf_other",
        paymentId: "p2",
        dedupeKey: owed.key,
        amountPaise: 5_000,
        status: "PENDING",
      });
      throw new Error("cascade transaction failed");
    });

    expect(await driveRefundOwed({ ...owed, attempts: 0 })).toMatchObject({
      kind: "failed",
    });
  });
});

describe("a drive's own refund confirmed FAILED", () => {
  /** The front door reserves under the key; `failNow` fails it in-flight, as a refusal does. */
  function reservesThenThrows(failNow: boolean) {
    const { RefundGatewayError } = refundModule as unknown as {
      RefundGatewayError: new (message: string, gatewayCode?: string) => Error;
    };
    mockRefundBookingPayment.mockImplementationOnce(
      async (input: { paymentId: string; dedupeKey: string }) => {
        const row: RefundRow = {
          id: `rf_${mockRefunds.length + 1}`,
          paymentId: input.paymentId,
          dedupeKey: input.dedupeKey,
          amountPaise: 5_000,
          status: "PENDING",
        };
        mockRefunds.push(row);
        if (failNow) await failRow(row);
        throw new RefundGatewayError("gateway refund failed");
      },
    );
  }
  /** The failing transaction, as reconcile or the front door runs it. */
  const failRow = (row: RefundRow) =>
    failRefund(row.id, async () => {
      row.status = "FAILED";
      return { count: 1 };
    });
  /** The key frees once its refund failed, as the front door's replay check does. */
  const freeKey = () =>
    mockRefunds.forEach((r) => {
      if (r.status === "FAILED") r.dedupeKey = null;
    });

  it("counts a refusal once, in the transaction that failed it, not again in the drive", async () => {
    seat("p1", 10_000);
    const owed = marker("p1", 5_000);
    reservesThenThrows(true);

    expect((await driveRefundOwed({ ...owed, attempts: 0 })).kind).toBe(
      "failed",
    );
    expect(mockRows.get("p1")!.refundOwedAttempts).toBe(1);
  });

  it("an ambiguous answer reconcile later fails counts, so three cycles page once", async () => {
    seat("p1", 10_000);
    const owed = marker("p1", 5_000);
    for (let cycle = 0; cycle < 3; cycle += 1) {
      reservesThenThrows(false);
      const attempts = mockRows.get("p1")!.refundOwedAttempts;
      expect((await driveRefundOwed({ ...owed, attempts })).kind).toBe(
        "refunded",
      );
      await failRow(mockRefunds[mockRefunds.length - 1]);
      freeKey();
      // Each attempt is claimed silently; the payer hears once, when no try is left.
      expect((await notifyFailedRefunds()).notified).toBe(cycle === 2 ? 1 : 0);
    }
    expect(mockRows.get("p1")).toMatchObject({
      refundOwedKey: "cancel:appt:p1",
      refundOwedAttempts: 3,
      refundOwedNextAt: null,
    });
    expect(mockRecordSystemError).toHaveBeenCalledTimes(1);
    expect((await retryAutoRefunds()).owed.scanned).toBe(0);
    expect((await notifyFailedRefunds()).notified).toBe(0);
    expect(mockSendRefundFailedEmail).toHaveBeenCalledTimes(1);
  });
});

describe("a hand refund once the owed refund already went out", () => {
  function ownRefundSucceeded() {
    seat("p1", 10_000);
    marker("p1", 5_000);
    Object.assign(mockRows.get("p1")!, { refundOwedAttempts: 3 });
    mockRefunds.push({
      id: "rf_own",
      paymentId: "p1",
      dedupeKey: "cancel:appt:p1",
      amountPaise: 5_000,
      status: "SUCCEEDED",
      createdAt: new Date("2026-11-02T06:30:00.000Z"),
      refundId: "rfnd_gw_123",
    });
  }
  /** The refusal names what went out, when, and its reference, and warns before a second payment. */
  const ALREADY_SENT_COPY =
    "₹50.00 already went back to the buyer on 2 Nov 2026 (refund rfnd_gw_123), so nothing is owed on this payment. Only submit again if you mean to refund more on top of this.";

  it("is refused inside the refund transaction, so nothing is paid twice", async () => {
    ownRefundSucceeded();
    await expect(
      settleOwedByHand(mockDb as never, "p1", { kind: "whole" }),
    ).rejects.toMatchObject({
      code: "OWED_REFUND_ALREADY_SENT",
      message: ALREADY_SENT_COPY,
    });
  });

  it("is refused before the transaction, and the stale marker is cleared", async () => {
    ownRefundSucceeded();
    await expect(
      refuseIfOwedAlreadySent("p1", mockRows.get("p1")!.refundOwedKey),
    ).rejects.toMatchObject({
      code: "OWED_REFUND_ALREADY_SENT",
      message: ALREADY_SENT_COPY,
    });
    expect(mockRows.get("p1")).toMatchObject({
      refundOwedKey: null,
      refundOwedAttempts: 0,
    });
    // The next attempt is an ordinary refund.
    await expect(
      refuseIfOwedAlreadySent("p1", mockRows.get("p1")!.refundOwedKey),
    ).resolves.toBeUndefined();
  });

  it("lets a hand refund through while the owed refund has not gone out", async () => {
    seat("p1", 10_000);
    marker("p1", 5_000);
    await expect(
      refuseIfOwedAlreadySent("p1", mockRows.get("p1")!.refundOwedKey),
    ).resolves.toBeUndefined();
    expect(mockRows.get("p1")!.refundOwedKey).toBe("cancel:appt:p1");
  });
});

describe("whole-event refunds", () => {
  it("stamps every seat, drives ten inline, and the sweep drains the rest, each keyed", async () => {
    for (let i = 1; i <= 25; i += 1) seat(`s${i}`, 1_000);

    const summary = await refundWholeEventPayments(
      "webinar",
      "web1",
      "cancelled",
      "u1",
      { releasedAt: new Date() },
    );
    expect(summary.refundsIssued).toBe(10);
    expect(summary.deferred).toBe(15);
    expect(summary.alreadyRefunded).toBe(false);

    await retryAutoRefunds({ limit: 10 });
    const last = await retryAutoRefunds({ limit: 10 });
    expect(last.owed.refunded).toBe(5);

    expect(mockRefunds).toHaveLength(25);
    expect(new Set(mockRefunds.map((r) => r.dedupeKey)).size).toBe(25);
    expect(mockRefunds[0].dedupeKey).toBe("event-cancel:web1:pay:s1");
    // A repeat sweep finds nothing left to drive.
    expect((await retryAutoRefunds({ limit: 10 })).owed.scanned).toBe(0);
  });

  it("commits every seat it stamps, sent now or left to the sweep, and a repeat commits none of them again", async () => {
    for (let i = 1; i <= 25; i += 1) seat(`s${i}`, 1_000);
    const run = () =>
      refundWholeEventPayments("webinar", "web1", "cancelled", "u1", {
        releasedAt: new Date(),
      });

    expect(await run()).toMatchObject({
      refundedPaise: 10_000,
      deferred: 15,
      committedPaise: 25_000,
      committedPendingPaise: 15_000,
    });
    expect(await run()).toMatchObject({
      refundedPaise: 10_000,
      committedPaise: 0,
      committedPendingPaise: 0,
    });
  });

  it.each([
    ["every seat pending", ["PENDING", "PENDING", "PENDING"], 3_000],
    ["one seat pending", ["PENDING", "SUCCEEDED", "SUCCEEDED"], 1_000],
    ["every seat settled", ["SUCCEEDED", "SUCCEEDED", "SUCCEEDED"], 0],
    ["one seat failed and still owed", ["SUCCEEDED", "FAIL"], 1_000],
  ])(
    "records what is still to reach the payers: %s",
    async (_label, answers, pendingPaise) => {
      answers.forEach((answer, i) => {
        seat(`s${i}`, 1_000);
        mockRefundBookingPayment.mockImplementationOnce(async () => {
          if (answer === "FAIL") throw new Error("gateway down");
          return {
            refundId: `rf_s${i}`,
            amountRefundedPaise: 1_000,
            rail: "GATEWAY",
            status: answer,
          };
        });
      });

      expect(
        await refundWholeEventPayments("webinar", "web1", "cancelled", "u1", {
          releasedAt: new Date(),
        }),
      ).toMatchObject({
        committedPaise: answers.length * 1_000,
        committedPendingPaise: pendingPaise,
      });
    },
  );

  it("commits nothing when an overlapping run stamped every seat after this one planned them", async () => {
    seat("s1", 1_000);
    seat("s2", 1_000);
    const stamp = mockDb.$executeRaw.getMockImplementation()!;
    // The other run's stamp lands first; this run's then finds no unmarked row.
    mockDb.$executeRaw.mockImplementationOnce(async (sql) => {
      await stamp(sql);
      return stamp(sql);
    });

    expect(
      await refundWholeEventPayments("webinar", "web1", "cancelled", "u1", {
        releasedAt: new Date(),
      }),
    ).toMatchObject({ plannedPaise: 2_000, committedPaise: 0 });
  });

  it("a caller out of its request budget drives no seat inline: every stamped seat is deferred and the sweep pays each once", async () => {
    for (let i = 1; i <= 3; i += 1) seat(`s${i}`, 1_000);
    const plans = await mockDb.$transaction((tx) =>
      stampWholeEventRefundsOwed(tx as Tx, {
        kind: "webinar",
        eventId: "web1",
        reason: "cancelled",
        releasedAt: new Date(),
      }),
    );

    const summary = await refundWholeEventPayments(
      "webinar",
      "web1",
      "cancelled",
      "u1",
      {
        plans: plans as Awaited<ReturnType<typeof stampWholeEventRefundsOwed>>,
        until: Date.now(),
      },
    );
    expect(summary.refundsIssued).toBe(0);
    expect(summary.deferred).toBe(3);
    expect(summary.failures).toEqual([]);
    expect(mockRefunds).toHaveLength(0);

    expect((await retryAutoRefunds({ limit: 10 })).owed.refunded).toBe(3);
    expect(mockRefunds).toHaveLength(3);
  });

  it("escalates a credit seat delivered part of a series instead of stamping it", async () => {
    seat("f1", 0, "free_abc");
    const ledgers = new Map([
      ["f1", { unitPaise: BigInt(0), deliveredHeld: 1, occRefundedPaise: 0 }],
    ]);
    const summary = await refundWholeEventPayments(
      "class",
      "cls1",
      "cancelled",
      "u1",
      { ledgers: ledgers as never, releasedAt: new Date() },
    );
    expect(mockRows.get("f1")!.refundOwedKey).toBeNull();
    expect(mockRefundBookingPayment).not.toHaveBeenCalled();
    expect(summary.failures).toEqual([
      expect.objectContaining({ paymentId: "f1" }),
    ]);
  });

  it("holds back a disputed seat, keeping its marker for after the dispute", async () => {
    seat("d1", 1_000).disputed = true;
    seat("d2", 1_000);
    const summary = await refundWholeEventPayments(
      "webinar",
      "web1",
      "cancelled",
      "u1",
      { releasedAt: new Date() },
    );
    expect(summary.refundsIssued).toBe(1);
    expect(summary.failures[0]).toMatchObject({
      paymentId: "d1",
      waitsForDispute: true,
    });
    expect(mockRows.get("d1")!.refundOwedKey).toBe("event-cancel:web1:pay:d1");
    // The sweep skips a live dispute too.
    expect((await retryAutoRefunds()).owed.scanned).toBe(0);
  });

  it("a seat whose owed refund changed mid-drive is not reported as waiting for a dispute", async () => {
    seat("c1", 1_000);
    const { RefundValidationError } = refundModule as unknown as {
      RefundValidationError: new (message: string, code: string) => Error;
    };
    mockRefundBookingPayment.mockImplementationOnce(async () => {
      throw new RefundValidationError("changed", "OWED_MARKER_CHANGED");
    });

    const summary = await refundWholeEventPayments(
      "webinar",
      "web1",
      "cancelled",
      "u1",
      { releasedAt: new Date() },
    );

    expect(summary.failures).toHaveLength(1);
    expect(summary.failures[0].waitsForDispute).toBeUndefined();
    expect(summary.failures[0].error).toMatch(/owed refund changed/i);
    // The marker stays for the next drive.
    expect(mockRows.get("c1")!.refundOwedKey).toBe("event-cancel:web1:pay:c1");
  });

  it("refunds the disputed seat its stamped share once the dispute is won, spending no attempt while it waited", async () => {
    seat("d1", 5_000).disputed = true;
    await refundWholeEventPayments("webinar", "web1", "cancelled", "u1", {
      releasedAt: new Date(),
    });
    await retryAutoRefunds();
    expect(mockRefunds).toHaveLength(0);
    expect(mockRows.get("d1")!.refundOwedAttempts).toBe(0);

    mockRows.get("d1")!.disputed = false;
    const won = await retryAutoRefunds();

    expect(won.owed.refunded).toBe(1);
    expect(mockRefunds).toEqual([
      expect.objectContaining({
        paymentId: "d1",
        amountPaise: 5_000,
        dedupeKey: "event-cancel:web1:pay:d1",
      }),
    ]);
    expect(mockRows.get("d1")!.refundOwedKey).toBeNull();
  });

  describe("a webinar cancelled while a seat of 600,000 was disputed, 300,000 lost", () => {
    const cancelUnderDispute = async () => {
      seat("d1", 600_000).disputed = true;
      await refundWholeEventPayments("webinar", "web1", "cancelled", "u1", {
        releasedAt: new Date(),
      });
    };

    it("cancel then verdict: the 600,000 owed comes off by the 300,000 the bank returned, and the sweep pays 300,000", async () => {
      await cancelUnderDispute();
      expect(mockRows.get("d1")!.refundOwedPaise).toBe(600_000);

      // The verdict's transaction nets the marker, then the dispute is no longer live.
      await netOwedOfDisputeReturn(mockDb as never, "d1", 300_000);
      mockRows.get("d1")!.disputed = false;
      await retryAutoRefunds();

      expect(mockRefunds).toEqual([
        expect.objectContaining({
          paymentId: "d1",
          amountPaise: 300_000,
          dedupeKey: "event-cancel:web1:pay:d1",
        }),
      ]);
      expect(mockRows.get("d1")!.refundOwedKey).toBeNull();
    });

    it("an incident's 200,000 owed is its own obligation: the bank's 300,000 passes through whole and the marker keeps its key and amount", async () => {
      const row = seat("d1", 800_000);
      row.refundOwedKey = "incident:inc1:occ1:u1";
      row.refundOwedPaise = 200_000;

      await expect(
        netOwedOfDisputeReturn(mockDb as never, "d1", 300_000),
      ).resolves.toBe(300_000);
      expect(mockRows.get("d1")).toMatchObject({
        refundOwedKey: "incident:inc1:occ1:u1",
        refundOwedPaise: 200_000,
      });
    });

    it("cancel then a verdict that returned as much as was owed: the marker clears and nothing is paid", async () => {
      await cancelUnderDispute();

      await netOwedOfDisputeReturn(mockDb as never, "d1", 600_000);
      mockRows.get("d1")!.disputed = false;
      await retryAutoRefunds();

      expect(mockRows.get("d1")!.refundOwedKey).toBeNull();
      expect(mockRefunds).toHaveLength(0);
    });

    it("verdict then cancel: the seat the dispute ended is no longer live, so the cancel owes it nothing more", async () => {
      // The verdict ended the seat and stamped its own 300,000.
      const row = seat("d1", 800_000);
      row.refundOwedKey = "dispute-lost:row_1:pay:d1";
      row.refundOwedPaise = 300_000;
      mockDb.appointmentParticipant.findMany.mockResolvedValueOnce([]);

      const summary = await refundWholeEventPayments(
        "class",
        "cls1",
        "cancelled",
        "u1",
        { releasedAt: new Date() },
      );

      expect(summary.refundsIssued).toBe(0);
      expect(row.refundOwedKey).toBe("dispute-lost:row_1:pay:d1");
      expect(row.refundOwedPaise).toBe(300_000);
    });

    it("leaves a credit restoration and a payment that owes nothing alone", async () => {
      const credit = seat("c1", 0, "free_abc");
      credit.refundOwedKey = "event-cancel:cls1:pay:c1";
      seat("n1", 800_000);

      await netOwedOfDisputeReturn(mockDb as never, "c1", 300_000);
      await netOwedOfDisputeReturn(mockDb as never, "n1", 300_000);

      expect(credit.refundOwedKey).toBe("event-cancel:cls1:pay:c1");
      expect(mockRows.get("n1")!.refundOwedKey).toBeNull();
    });
  });

  it("clears the disputed seat's marker with nothing refunded once the dispute is lost", async () => {
    seat("d1", 8_000).disputed = true;
    await refundWholeEventPayments("webinar", "web1", "cancelled", "u1", {
      releasedAt: new Date(),
    });
    expect(mockRows.get("d1")!.refundOwedKey).toBe("event-cancel:web1:pay:d1");

    // The bank already returned the money, so the front door has nothing left to refund.
    Object.assign(mockRows.get("d1")!, {
      disputed: false,
      bankReturnedPaise: 8_000,
    });
    const { RefundValidationError } = refundModule as unknown as {
      RefundValidationError: new (message: string, code: string) => Error;
    };
    mockRefundBookingPayment.mockRejectedValue(
      new RefundValidationError("charged back", "ALREADY_FULLY_REFUNDED"),
    );
    const lost = await retryAutoRefunds();

    expect(lost.owed.settled).toBe(1);
    expect(mockRefunds).toHaveLength(0);
    expect(mockRows.get("d1")!.refundOwedKey).toBeNull();
    expect(mockRows.get("d1")!.refundOwedAttempts).toBe(0);
    // Nothing is left for a later run to drive or to page about.
    expect((await retryAutoRefunds()).owed.scanned).toBe(0);
  });
});

/** One gateway attempt that leaves a refund row of `status` and throws. */
function failsOnce(status: "FAILED" | "PENDING") {
  mockRefundBookingPayment.mockImplementationOnce(
    async (input: { paymentId: string; dedupeKey: string }) => {
      mockRefunds.push({
        id: `rf_${mockRefunds.length + 1}`,
        paymentId: input.paymentId,
        dedupeKey: input.dedupeKey,
        amountPaise: 5_000,
        status,
      });
      throw new Error(status === "FAILED" ? "BAD_REQUEST_ERROR" : "timeout");
    },
  );
}

/** Each drive writes one FAILED refund row, as the front door does on a definitive refusal. */
function gatewayFails(gatewayCode: string | undefined) {
  const { RefundGatewayError } = refundModule as unknown as {
    RefundGatewayError: new (message: string, gatewayCode?: string) => Error;
  };
  mockRefundBookingPayment.mockImplementation(
    async (input: { paymentId: string; dedupeKey: string }) => {
      mockRefunds.push({
        id: `rf_${mockRefunds.length + 1}`,
        paymentId: input.paymentId,
        dedupeKey: input.dedupeKey,
        amountPaise: 5_000,
        status: "FAILED",
      });
      throw new RefundGatewayError("gateway refund failed", gatewayCode);
    },
  );
}

describe("a gateway that does not know the payment", () => {
  it("retires a 404 on its first attempt with one FAILED refund and one page", async () => {
    seat("p1", 10_000);
    marker("p1", 5_000);
    gatewayFails("GATEWAY_NOT_FOUND");

    const first = await retryAutoRefunds();
    expect(first.owed.stuck).toEqual(["p1"]);
    expect((await retryAutoRefunds()).owed.scanned).toBe(0);
    expect(mockRows.get("p1")!.refundOwedAttempts).toBe(3);
    expect(mockRefunds.filter((r) => r.status === "FAILED")).toHaveLength(1);
    expect(mockRecordSystemError).toHaveBeenCalledTimes(1);
  });

  it("keeps retrying a 5xx until the attempt budget is spent", async () => {
    seat("p1", 10_000);
    marker("p1", 5_000);
    gatewayFails("SERVER_ERROR");

    expect((await retryAutoRefunds()).owed.stuck).toEqual([]);
    expect(mockRows.get("p1")!.refundOwedAttempts).toBe(1);
    elapse("p1");
    expect((await retryAutoRefunds()).owed.scanned).toBe(1);
    expect(mockRecordSystemError).not.toHaveBeenCalled();
  });
});

describe("a failed gateway attempt", () => {
  it("re-drives a definitive refusal on the next sweep and clears on success", async () => {
    seat("p1", 10_000);
    marker("p1", 5_000);
    failsOnce("FAILED");

    expect((await retryAutoRefunds()).owed.failed).toBe(1);
    expect(mockRows.get("p1")!.refundOwedKey).toBe("cancel:appt:p1");
    elapse("p1");
    expect((await retryAutoRefunds()).owed.refunded).toBe(1);
    expect(mockRows.get("p1")!.refundOwedKey).toBeNull();
    const moved = mockRefunds.filter((r) => r.status === "SUCCEEDED");
    expect(moved.map((r) => r.amountPaise)).toEqual([5_000]);
  });

  it("leaves an ambiguous attempt to reconcile, never re-driving it", async () => {
    seat("p1", 10_000);
    marker("p1", 5_000);
    failsOnce("PENDING");

    await retryAutoRefunds();
    elapse("p1");
    expect((await retryAutoRefunds()).owed.scanned).toBe(0);
    expect(mockRefundBookingPayment).toHaveBeenCalledTimes(1);
  });

  it("does not tell the payer a refund failed while the payment still owes it", async () => {
    seat("p1", 10_000);
    marker("p1", 5_000);
    mockRefunds.push(
      {
        id: "rf_attempt",
        paymentId: "p1",
        dedupeKey: null,
        amountPaise: 5_000,
        status: "FAILED",
      },
      // A failure from before the door stamped the marker is not its attempt: it waits for that refund to end.
      {
        id: "rf_earlier",
        paymentId: "p1",
        dedupeKey: "admin-refund:earlier",
        amountPaise: 1_000,
        status: "FAILED",
        createdAt: new Date(Date.now() - 24 * 60 * 60_000),
      },
    );

    expect((await notifyFailedRefunds()).notified).toBe(0);
    // Claimed silently, so a later success never sends a stale failure email.
    expect(mockRefunds[0].failedNotifiedAt).toBeInstanceOf(Date);
    expect(mockRefunds[1].failedNotifiedAt).toBeUndefined();

    Object.assign(mockRows.get("p1")!, { refundOwedKey: null });
    expect((await notifyFailedRefunds()).notified).toBe(1);
    expect(mockRows.get("p1")).toMatchObject({
      refundOwedKey: "refund-failed:rf_earlier",
      refundOwedPaise: 1_000,
      refundOwedAttempts: 3,
    });
    expect(mockSendRefundFailedEmail).toHaveBeenCalledTimes(1);
    expect(mockSendRefundFailedEmail).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ amountPaise: 1_000 }),
      null,
    );
  });
});

describe("owed-refund backoff", () => {
  const HOUR = 60 * 60_000;
  const waitOf = (id: string, from: number) =>
    mockRows.get(id)!.refundOwedNextAt!.getTime() - from;

  it("waits 1 h, then 4 h, between failed drives and pages once at the cap", async () => {
    seat("p1", 10_000);
    marker("p1", 5_000);
    gatewayFails("SERVER_ERROR");

    let at = Date.now();
    await retryAutoRefunds();
    expect(mockRows.get("p1")!.refundOwedAttempts).toBe(1);
    expect(waitOf("p1", at)).toBeGreaterThanOrEqual(HOUR);
    expect(waitOf("p1", at)).toBeLessThan(HOUR + 60_000);
    // Inside the backoff the sweep does not claim the marker.
    expect((await retryAutoRefunds()).owed.scanned).toBe(0);
    expect(mockRefundBookingPayment).toHaveBeenCalledTimes(1);

    elapse("p1");
    at = Date.now();
    await retryAutoRefunds();
    expect(mockRows.get("p1")!.refundOwedAttempts).toBe(2);
    expect(waitOf("p1", at)).toBeGreaterThanOrEqual(4 * HOUR);
    expect(waitOf("p1", at)).toBeLessThan(4 * HOUR + 60_000);
    expect(mockRecordSystemError).not.toHaveBeenCalled();

    elapse("p1");
    expect((await retryAutoRefunds()).owed.stuck).toEqual(["p1"]);
    expect(mockRows.get("p1")).toMatchObject({
      refundOwedKey: "cancel:appt:p1",
      refundOwedAttempts: 3,
      refundOwedNextAt: null,
    });
    expect(mockRecordSystemError).toHaveBeenCalledTimes(1);
    expect((await retryAutoRefunds()).owed.scanned).toBe(0);
  });

  it("writes nothing for a drive that read a stale attempt count", async () => {
    seat("p1", 10_000);
    const owed = marker("p1", 5_000);
    const nextAt = new Date(Date.now() + HOUR);
    Object.assign(mockRows.get("p1")!, {
      refundOwedAttempts: 2,
      refundOwedNextAt: nextAt,
    });
    gatewayFails("SERVER_ERROR");

    const outcome = await driveRefundOwed({ ...owed, attempts: 1 });
    expect(outcome.kind).toBe("failed");
    expect(mockRows.get("p1")).toMatchObject({
      refundOwedAttempts: 2,
      refundOwedNextAt: nextAt,
    });
    expect(mockRecordSystemError).not.toHaveBeenCalled();
  });

  it("clears the next-drive time with the marker", async () => {
    seat("p1", 10_000);
    marker("p1", 5_000);
    mockRows.get("p1")!.refundOwedNextAt = new Date(Date.now() - 1);

    expect((await retryAutoRefunds()).owed.refunded).toBe(1);
    expect(mockRows.get("p1")).toMatchObject({
      refundOwedKey: null,
      refundOwedNextAt: null,
    });
  });
});

describe("a hand refund during the backoff", () => {
  /** The marker side of the operator's refund transaction, as the front door runs it. */
  const handRefund = (id: string, handPaise: number) =>
    settleOwedByHand(mockDb as never, id, {
      kind: "amount",
      handPaise,
      refundableBeforePaise: 10_000,
    });

  /** One failed sweep drive: attempt 1, next drive an hour out. */
  async function failedOnce() {
    seat("p1", 10_000);
    const owed = marker("p1", 5_000);
    mockRefundBookingPayment.mockRejectedValueOnce(new Error("gateway 503"));
    await retryAutoRefunds();
    return owed;
  }

  it("clears a fully covered marker in its own transaction, and the sweep then does nothing", async () => {
    await failedOnce();
    expect((await handRefund("p1", 5_000))?.stillOwedPaise).toBe(0);
    expect(mockRows.get("p1")).toMatchObject({
      refundOwedKey: null,
      refundOwedAttempts: 0,
      refundOwedNextAt: null,
    });
    elapse("p1");
    expect((await retryAutoRefunds()).owed.scanned).toBe(0);
    expect(mockRefunds).toHaveLength(0);
  });

  it("reduces a partly covered marker, and the sweep later pays only the remainder", async () => {
    await failedOnce();
    const backoff = mockRows.get("p1")!.refundOwedNextAt;
    expect((await handRefund("p1", 2_000))?.note).toBe(
      "Settled ₹20.00 of the owed ₹50.00; ₹30.00 still owed and retrying.",
    );
    expect(mockRows.get("p1")).toMatchObject({
      refundOwedKey: "cancel:appt:p1",
      refundOwedPaise: 3_000,
      refundOwedAttempts: 1,
      refundOwedNextAt: backoff,
    });
    expect((await retryAutoRefunds()).owed.scanned).toBe(0);
    elapse("p1");
    expect((await retryAutoRefunds()).owed.refunded).toBe(1);
    expect(mockRefunds.map((r) => r.amountPaise)).toEqual([3_000]);
    expect(mockRows.get("p1")!.refundOwedKey).toBeNull();
  });

  it("stops the door's own drive once a hand refund changed its marker", async () => {
    seat("p1", 10_000);
    // The marker as the cancel door stamped it and is about to drive it.
    const owed = marker("p1", 5_000);
    await handRefund("p1", 2_000);
    expect((await driveRefundOwed(owed)).kind).toBe("blocked");
    await handRefund("p1", 3_000);
    expect((await driveRefundOwed(owed)).kind).toBe("settled");
    expect(mockRefunds).toHaveLength(0);
  });
});

describe("retry-auto-refunds: the owed cohort", () => {
  const report = () =>
    reportModule as unknown as {
      reportSentryError: Mock;
      reportSentryMessage: Mock;
      reportSentryMessageDelivered: Mock;
    };
  /** Pages the sweep sent: confirmed, or unremembered after a failed claim. */
  const pages = () =>
    [
      ...report().reportSentryError.mock.calls,
      ...report().reportSentryMessage.mock.calls,
      ...report().reportSentryMessageDelivered.mock.calls,
    ].filter(([, opts]) => String(opts?.op).startsWith("retry-auto-refunds"))
      .length;
  beforeEach(() => {
    mockFindings.length = 0;
    report().reportSentryError.mockClear();
    report().reportSentryMessage.mockClear();
  });

  it("pages an owed refund's first failure in this sweep even when another door already counted an attempt", async () => {
    seat("p1", 10_000);
    marker("p1", 4_000);
    // The expiry job drove it once, counted the attempt and paged nothing.
    mockRows.get("p1")!.refundOwedAttempts = 1;
    mockRefundBookingPayment.mockRejectedValue(new Error("gateway 503"));
    report().reportSentryMessageDelivered.mockClear();
    // Earlier cases paged a "gateway 503" this process hour; the throttle would hold this one.
    resetSentryBudgetState();

    await retryAutoRefunds();

    expect(pages()).toBe(1);
  });

  it("pages a trial refund's failed earnings hold on a later run when the budget held it and its marker cleared", async () => {
    seat("t1", 0, "free_abc");
    Object.assign(mockRows.get("t1")!, {
      refundOwedKey: "trial-cancel:trial-1:t1",
      refundOwedReason: "trial cancellation",
      refundOwedAt: longAgo(),
    });
    mockDb.expertEarnings.updateMany.mockRejectedValueOnce(
      new Error("earnings hold write timed out"),
    );
    mockRecordSystemError.mockClear();
    report().reportSentryMessageDelivered.mockClear();
    resetSentryBudgetState();
    // Ten other faults this hour open the per-process breaker.
    for (let i = 0; i < 10; i++) {
      applyErrorBudget({ message: `unrelated fault ${"x".repeat(i + 1)}` });
    }

    const held = await retryAutoRefunds();
    expect(held.heldFailures).toBe(1);
    // The audit row is kept, and the batch report alone carries it to Sentry.
    expect(mockRecordSystemError).toHaveBeenCalledWith(
      expect.objectContaining({
        context: expect.objectContaining({ paymentId: "t1" }),
        skipSentry: true,
      }),
    );
    expect(mockRows.get("t1")!.refundOwedKey).toBeNull();
    expect(pages()).toBe(0);

    // An hour on, the breaker has closed; the row no longer fails, and its pending page goes.
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 60 * 60 * 1000 });
    onTestFinished(() => void vi.useRealTimers());
    resetSentryBudgetState();
    const later = await retryAutoRefunds();
    expect(later.newFailures).toBe(1);
    expect(pages()).toBe(1);
  });

  describe("a cancelled plan's marker that finds nothing left to refund", () => {
    /** The bank already returned the whole price, so the drive only clears the marker. */
    const emptied = (status: string) => {
      Object.assign(seat("m1", 8_000), {
        refundOwedKey: "cancel:appt-1:m1",
        refundOwedReason: "mentorship cancelled",
        refundOwedAt: longAgo(),
        bankReturnedPaise: 8_000,
        appointment: { mentorship: { status } },
      });
      const { RefundValidationError } = refundModule as unknown as {
        RefundValidationError: new (message: string, code: string) => Error;
      };
      mockRefundBookingPayment.mockRejectedValueOnce(
        new RefundValidationError("nothing left", "ALREADY_FULLY_REFUNDED"),
      );
    };
    const keptTranches = expect.objectContaining({
      where: expect.objectContaining({
        paymentId: "m1",
        cycleOrdinal: { not: null },
        holdUntilAt: null,
      }),
      data: { holdUntilAt: expect.any(Date) },
    });

    it("starts the kept tranches' payout hold as it clears", async () => {
      emptied("CANCELLED");
      await retryAutoRefunds();
      expect(mockRows.get("m1")!.refundOwedKey).toBeNull();
      expect(mockDb.expertEarnings.updateMany).toHaveBeenCalledWith(
        keptTranches,
      );
    });

    it("still owes when the hold cannot be written, and the next run starts it", async () => {
      emptied("CANCELLED");
      mockDb.expertEarnings.updateMany.mockRejectedValueOnce(
        new Error("connection reset"),
      );
      const result = await retryAutoRefunds();
      expect(result.owed.settled).toBe(0);
      expect(mockRows.get("m1")!.refundOwedKey).toBe("cancel:appt-1:m1");

      emptied("CANCELLED");
      const retried = await retryAutoRefunds();
      expect(retried.owed.settled).toBe(1);
      expect(mockRows.get("m1")!.refundOwedKey).toBeNull();
      expect(mockDb.expertEarnings.updateMany).toHaveBeenLastCalledWith(
        keptTranches,
      );
    });

    it("leaves a live plan's tranches to their sessions", async () => {
      emptied("APPROVED");
      await retryAutoRefunds();
      expect(mockRows.get("m1")!.refundOwedKey).toBeNull();
      expect(mockDb.expertEarnings.updateMany).not.toHaveBeenCalled();
    });
  });

  it("starts a settled trial refund's earnings hold", async () => {
    seat("t1", 0, "free_abc");
    Object.assign(mockRows.get("t1")!, {
      refundOwedKey: "trial-cancel:trial-1:t1",
      refundOwedReason: "trial cancellation",
      refundOwedAt: longAgo(),
    });
    await retryAutoRefunds();
    expect(mockDb.expertEarnings.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          paymentId: "t1",
          holdUntilAt: null,
          expertProfileId: "cp-1",
        }),
        data: { holdUntilAt: expect.any(Date) },
      }),
    );
  });

  it("surfaces markers older than six hours once, reading the persisted amount", async () => {
    seat("p1", 10_000);
    marker("p1", 4_000);
    // Three hours old: still inside the backoff, so not yet surfaced.
    seat("p2", 10_000);
    marker("p2", 4_000);
    mockRows.get("p2")!.refundOwedAt = new Date(Date.now() - 3 * 60 * 60_000);
    mockRefundBookingPayment.mockRejectedValue(new Error("gateway 503"));

    const result = await retryAutoRefunds();
    expect(result.owed.failed).toBe(2);
    expect(result.owed.aged).toBe(1);
    expect(mockRecordSystemEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        context: {
          owed: [
            expect.objectContaining({ paymentId: "p1", owedPaise: 4_000 }),
          ],
        },
      }),
    );
  });
});

/** The fill's settlement on a released seat: the verdict nets the marker stamped before it, and the marker is due. */
async function settleFigure(paymentId: string, figurePaise: number) {
  await netOwedOfDisputeReturn(mockDb as never, paymentId, figurePaise);
  await makeOwedRefundDue(mockDb as never, paymentId);
}

describe("an owed refund on a payment whose dispute closed with no figure: 800,000 seat, 600,000 owed", () => {
  const HOUR = 60 * 60_000;
  const { RefundValidationError } = refundModule as unknown as {
    RefundValidationError: new (message: string, code: string) => Error;
  };
  const waiting = () => {
    seat("d1", 800_000).awaitsFigure = true;
    return marker("d1", 600_000);
  };
  const kept = () =>
    expect(mockRows.get("d1")).toMatchObject({
      refundOwedKey: "cancel:appt:d1",
      refundOwedPaise: 600_000,
      refundOwedAttempts: 0,
    });

  it("the drive keeps the marker whole and delays it: nothing is refunded and no attempt is spent", async () => {
    const owed = waiting();
    const at = Date.now();

    expect(await driveRefundOwed(owed)).toEqual({
      kind: "blocked",
      by: "dispute-figure",
    });

    expect(mockRefundBookingPayment).not.toHaveBeenCalled();
    kept();
    expect(
      mockRows.get("d1")!.refundOwedNextAt!.getTime() - at,
    ).toBeGreaterThanOrEqual(6 * HOUR);
    // Delayed, so the sweep does not take it again on every run.
    await retryAutoRefunds();
    expect((await retryAutoRefunds()).owed.scanned).toBe(0);
    expect(mockRefundBookingPayment).not.toHaveBeenCalled();
  });

  it("the figure arriving as 300,000 nets the marker to 300,000, makes it due, and the sweep pays exactly that once", async () => {
    const owed = waiting();
    await driveRefundOwed(owed);

    mockRows.get("d1")!.awaitsFigure = false;
    await settleFigure("d1", 300_000);
    expect(mockRows.get("d1")).toMatchObject({
      refundOwedPaise: 300_000,
      refundOwedNextAt: null,
    });
    await retryAutoRefunds();
    await retryAutoRefunds();

    expect(mockRefunds).toEqual([
      expect.objectContaining({
        paymentId: "d1",
        amountPaise: 300_000,
        dedupeKey: "cancel:appt:d1",
      }),
    ]);
    expect(mockRows.get("d1")!.refundOwedKey).toBeNull();
  });

  it("an inline drive that read no attempt count still rests a marker that failed before", async () => {
    const owed = waiting();
    mockRows.get("d1")!.refundOwedAttempts = 1;
    const at = Date.now();

    await driveRefundOwed(owed);

    expect(
      mockRows.get("d1")!.refundOwedNextAt!.getTime() - at,
    ).toBeGreaterThanOrEqual(6 * HOUR);
    expect(mockRows.get("d1")!.refundOwedAttempts).toBe(1);
  });

  it("a figure that lands between the drive's read and its rest leaves the netted remainder due", async () => {
    const owed = waiting();
    mockDb.dispute.findFirst.mockImplementationOnce(async () => {
      // The fill commits right after this read.
      Object.assign(mockRows.get("d1")!, {
        awaitsFigure: false,
        refundOwedPaise: 300_000,
        refundOwedNextAt: null,
      });
      return { id: "dsp_row_1" };
    });

    await driveRefundOwed(owed);

    expect(mockRows.get("d1")).toMatchObject({
      refundOwedKey: "cancel:appt:d1",
      refundOwedPaise: 300_000,
      refundOwedNextAt: null,
    });
  });

  it.each([
    ["nets it to 300,000", 300_000],
    ["records 0, so all 600,000 is still owed", 600_000],
  ])(
    "a refusal for no balance while the figure lands: a fill that %s keeps the marker due, not cleared",
    async (_label, owedAfterFill) => {
      seat("d1", 800_000);
      const owed = marker("d1", 600_000);
      mockRefundBookingPayment.mockImplementationOnce(async () => {
        // The stand-in read the balance as spent; the fill then commits.
        mockRows.get("d1")!.refundOwedPaise = owedAfterFill;
        throw new RefundValidationError(
          "charged back",
          "ALREADY_FULLY_REFUNDED",
        );
      });

      expect((await driveRefundOwed(owed)).kind).toBe("blocked");

      expect(mockRows.get("d1")).toMatchObject({
        refundOwedKey: "cancel:appt:d1",
        refundOwedPaise: owedAfterFill,
      });
      await retryAutoRefunds();
      expect(mockRefunds).toEqual([
        expect.objectContaining({
          paymentId: "d1",
          amountPaise: owedAfterFill,
        }),
      ]);
    },
  );

  it("a drive whose gateway call fails after the figure netted its marker spends no attempt and does not postpone the remainder", async () => {
    seat("d1", 800_000);
    const owed = marker("d1", 600_000);
    mockRefundBookingPayment.mockImplementationOnce(async () => {
      Object.assign(mockRows.get("d1")!, {
        refundOwedPaise: 300_000,
        refundOwedNextAt: null,
      });
      throw new Error("gateway 503");
    });

    expect((await driveRefundOwed(owed)).kind).toBe("failed");

    expect(mockRows.get("d1")).toMatchObject({
      refundOwedPaise: 300_000,
      refundOwedAttempts: 0,
      refundOwedNextAt: null,
    });
  });

  it("a figure at or above what is owed clears the marker, and nothing is paid", async () => {
    waiting();
    mockRows.get("d1")!.awaitsFigure = false;

    await settleFigure("d1", 800_000);
    await retryAutoRefunds();

    expect(mockRows.get("d1")!.refundOwedKey).toBeNull();
    expect(mockRefunds).toHaveLength(0);
  });

  it("a marker stamped after the verdict was stamped whole while the figure was unknown, so the figure nets it", async () => {
    waiting();
    mockRows.get("d1")!.refundOwedAt = new Date();

    await netOwedOfDisputeReturn(mockDb as never, "d1", 300_000);

    expect(mockRows.get("d1")!.refundOwedPaise).toBe(300_000);
  });

  it("a figure above the marker clears it and answers what is left of the figure", async () => {
    waiting();
    mockRows.get("d1")!.refundOwedPaise = 200_000;

    expect(await netOwedOfDisputeReturn(mockDb as never, "d1", 300_000)).toBe(
      100_000,
    );
    expect(mockRows.get("d1")!.refundOwedKey).toBeNull();
  });

  it("a figure of 0 leaves the whole 600,000 owed and due", async () => {
    waiting();
    mockRows.get("d1")!.refundOwedNextAt = new Date(Date.now() + HOUR);
    mockRows.get("d1")!.awaitsFigure = false;

    await settleFigure("d1", 0);

    expect(mockRows.get("d1")).toMatchObject({
      refundOwedPaise: 600_000,
      refundOwedNextAt: null,
    });
  });

  it("a verdict that commits figure-less during the drive: the door finds nothing left, and the marker is kept, not cleared", async () => {
    seat("d1", 800_000);
    const owed = marker("d1", 600_000);
    mockRefundBookingPayment.mockImplementationOnce(async () => {
      mockRows.get("d1")!.awaitsFigure = true;
      throw new RefundValidationError("charged back", "ALREADY_FULLY_REFUNDED");
    });

    expect((await driveRefundOwed(owed)).kind).toBe("blocked");
    kept();
  });

  it("the refund's own transaction finds the figure missing: the drive waits, spending no attempt", async () => {
    seat("d1", 800_000);
    const owed = marker("d1", 600_000);
    mockRefundBookingPayment.mockImplementationOnce(async () => {
      // A figure-less verdict committed before the refund's transaction read it.
      mockRows.get("d1")!.awaitsFigure = true;
      throw new RefundValidationError("awaits", "OWED_AWAITS_DISPUTE_FIGURE");
    });

    expect(await driveRefundOwed(owed)).toEqual({
      kind: "blocked",
      by: "dispute-figure",
    });
    kept();
  });

  it("a marker drive is refused inside the refund's transaction while the figure is missing", async () => {
    const owed = waiting();

    await expect(
      claimOwedMarker(
        mockDb as never,
        "d1",
        { owedMarker: { key: owed.key, amountPaise: 600_000 } },
        { kind: "amount", handPaise: 600_000, refundableBeforePaise: 600_000 },
      ),
    ).rejects.toMatchObject({ code: "OWED_AWAITS_DISPUTE_FIGURE" });
  });

  it("a whole-event cancel reports the seat as waiting for the dispute", async () => {
    seat("d1", 1_000).awaitsFigure = true;

    const summary = await refundWholeEventPayments(
      "webinar",
      "web1",
      "cancelled",
      "u1",
      { releasedAt: new Date() },
    );

    expect(summary.refundsIssued).toBe(0);
    expect(summary.failures[0]).toMatchObject({
      paymentId: "d1",
      waitsForDispute: true,
    });
    expect(mockRows.get("d1")!.refundOwedKey).toBe("event-cancel:web1:pay:d1");
  });
});

it("a plan's close owes ₹3,000 for its undelivered sessions, and one of them is refunded under its own key: ₹2,000 stays owed", async () => {
  const row = seat("plan1", 600_000);
  Object.assign(row, {
    refundOwedKey: "cancel:plan1",
    refundOwedPaise: 300_000,
    refundOwedReason: "plan cancelled",
    appointment: { mentorship: { status: "CANCELLED" } },
  });

  const settled = await claimOwedMarker(
    mockDb as never,
    "plan1",
    { settlesOwedByHand: true, dedupeKey: "occ:s2:pay:plan1" },
    { kind: "amount", handPaise: 100_000, refundableBeforePaise: 600_000 },
  );

  expect(settled).toMatchObject({ key: "cancel:plan1", settledPaise: 100_000 });
  expect(row).toMatchObject({
    refundOwedKey: "cancel:plan1",
    refundOwedPaise: 200_000,
  });
});
