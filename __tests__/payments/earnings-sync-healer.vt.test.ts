/**
 * @vitest-environment node
 */

/**
 * #1319 — earnings that could never be accrued, and nobody was told.
 *
 * Settlement for an org-funded checkout runs after the checkout transaction
 * commits; a failure there is recorded and stepped past. `syncPaymentEarnings`
 * is the only thing that repairs the result, and it looked back thirty days —
 * so a payment that stayed unaccrued for a month left the cohort silently and
 * the consultant was simply never paid for a session they had already
 * delivered. Meanwhile a payment the sweep could NOT heal (a booking that
 * resolves no consultant at all) was re-read on every run and skipped with a
 * `console.warn`, forever, which is not an alert.
 *
 * These tests pin the three behaviours that fixes that: the cohort ignores the
 * thirty-day boundary, an unhealable payment pages exactly once a day, and a
 * healable one still accrues.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
const mockPaymentFindMany = vi.hoisted(() => vi.fn());
const mockPaymentCount = vi.hoisted(() => vi.fn());
const mockPaymentFindFirst = vi.hoisted(() => vi.fn());
const mockPaymentUpdateMany = vi.hoisted(() => vi.fn());
const mockReportSentryMessage = vi.hoisted(() => vi.fn());
const mockConsultantEarningsFindMany = vi.hoisted(() => vi.fn());
const mockSystemEventFindMany = vi.hoisted(() => vi.fn());
const mockCreateEarningsFromPayment = vi.hoisted(() => vi.fn());
const mockRecordSystemError = vi.hoisted(() => vi.fn());

vi.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: {
    payment: {
      findMany: (...a: unknown[]) => mockPaymentFindMany(...a),
      count: (...a: unknown[]) => mockPaymentCount(...a),
      findFirst: (...a: unknown[]) => mockPaymentFindFirst(...a),
      updateMany: (...a: unknown[]) => mockPaymentUpdateMany(...a),
    },
    expertEarnings: {
      findMany: (...a: unknown[]) => mockConsultantEarningsFindMany(...a),
    },
    systemEvent: {
      findMany: (...a: unknown[]) => mockSystemEventFindMany(...a),
    },
    $disconnect: vi.fn(),
  },
}));

vi.mock("../../lib/payments/payouts/earnings-service", () => ({
  createEarningsFromPayment: (...a: unknown[]) =>
    mockCreateEarningsFromPayment(...a),
  ParkedCaptureEarningsError: class extends Error {},
}));

vi.mock("../../lib/enterprise/system-events", () => {
  return {
    recordSystemEvent: (...a: unknown[]) => mockRecordSystemError(...a),
    recordSystemError: (...a: unknown[]) => mockRecordSystemError(...a),
    recordSystemErrorSafe: (...a: unknown[]) => mockRecordSystemError(...a),
  };
});

vi.mock("../../lib/observability/report", () => ({
  reportSentryError: vi.fn(),
  reportSentryMessage: (...a: unknown[]) => mockReportSentryMessage(...a),
}));

// The lock is mutual exclusion, not correctness (#476/ADR 13); the sweep's
// behaviour is what is under test.
const mockLease = vi.hoisted(() => ({ controller: new AbortController() }));
vi.mock("../../lib/cron/with-cron-lock", () => ({
  LONG_JOB_TTL_MS: 1,
  withCronLock: (
    _job: string,
    _opts: unknown,
    fn: (lease: { signal: AbortSignal }) => unknown,
  ) => fn({ signal: mockLease.controller.signal }),
}));

import { syncPaymentEarnings } from "@/scripts/earnings/sync-payment-earnings";
import { notSettledElsewhereWhere } from "@/lib/payments/webhooks/auto-refund-marker";
import { matchesWhere, type Where } from "../fixtures/mem-db.vt";

const DAY = 24 * 60 * 60 * 1000;
const CONSULTANT_PROFILE = "cp-1";

/** A SUCCEEDED payment on a consultation whose plan names a consultant. */
function healablePayment(id: string, ageDays: number) {
  return {
    id,
    amountPaise: BigInt(500_000),
    originalAmountPaise: 500_000,
    appointmentId: `appt-${id}`,
    organizationId: null,
    createdAt: new Date(Date.now() - ageDays * DAY),
    appointment: {
      appointmentType: "CONSULTATION",
      consultation: {
        consultationPlan: { expertProfileId: CONSULTANT_PROFILE },
      },
      mentorship: null,
      webinar: null,
      class: null,
    },
  };
}

/** A booking that exists but names nobody who could be paid for it. */
function unaccruablePayment(id: string, ageDays: number) {
  const p = healablePayment(id, ageDays);
  return {
    ...p,
    appointment: { ...p.appointment, consultation: null },
  };
}

/** A payment with no booking at all — the orphaned-payment alerter's beat. */
function orphanPayment(id: string, ageDays: number) {
  const p = healablePayment(id, ageDays);
  return { ...p, appointmentId: null, appointment: null };
}

/** Answer the cursor-paginated scan with one page, then nothing. */
function servePayments(rows: unknown[]) {
  let served = false;
  mockPaymentFindMany.mockImplementation(async () => {
    if (served) return [];
    served = true;
    return rows;
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  mockLease.controller = new AbortController();
  mockPaymentCount.mockResolvedValue(0);
  mockPaymentFindFirst.mockResolvedValue(null);
  mockPaymentUpdateMany.mockResolvedValue({ count: 1 });
  mockConsultantEarningsFindMany.mockResolvedValue([]);
  mockSystemEventFindMany.mockResolvedValue([]);
  mockRecordSystemError.mockResolvedValue(undefined);
  mockCreateEarningsFromPayment.mockResolvedValue("earn-1");
  vi.spyOn(console, "log").mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("the cohort has no age window", () => {
  it("asks for every unaccrued SUCCEEDED payment, not the last thirty days", async () => {
    servePayments([]);

    await syncPaymentEarnings();

    const where = mockPaymentFindMany.mock.calls[0][0].where;
    expect(where).toEqual({
      paymentStatus: "SUCCEEDED",
      // NONE-rail sales and development mocks settle earnings in their own checkout tx.
      isMockPayment: false,
      paymentMethod: { not: "NONE" },
      appointmentId: { not: null },
      // Either kind of earnings row means the payment is settled.
      earnings: { none: {} },
      organizationEarnings: { none: {} },
      goodwillCoveredPaise: 0,
      // Money that already left is not owed to anyone; goodwill is the platform's own cost.
      refunds: {
        none: {
          status: { in: ["PENDING", "SUCCEEDED"] },
          OR: [{ purpose: null }, { purpose: "PART_OF_OWED" }],
        },
      },
      disputes: {
        none: {
          status: { in: ["LOST", "CHARGE_REFUNDED", "CLOSED"] },
          OR: [
            { deductedAmountPaise: null },
            { deductedAmountPaise: { gt: 0 } },
          ],
        },
      },
      // A parked capture's cash is already in UNAPPLIED_RECEIPTS.
      AND: [notSettledElsewhereWhere],
    });
    // The thirty-day floor is the bug; its absence is the fix.
    expect(where.createdAt).toBeUndefined();
  });

  // #1583 C-P0-05 — a SUCCEEDED payment whose refund already cascaded has no
  // earning to reverse against, so healing it would mint one nothing claws
  // back. The cohort excludes it and the run reports the excluded volume once.
  it("never passes a refunded payment to createEarningsFromPayment, and reports the excluded count once per run", async () => {
    // The cohort query is what excludes the row; the mock honours the
    // predicate the way the database would.
    const refunded = {
      ...healablePayment("pay-refunded", 3),
      refunds: [{ status: "SUCCEEDED", amountPaise: 500_000 }],
    };
    mockPaymentFindMany.mockImplementation(
      async (args: { where: { refunds?: { none: unknown } } }) =>
        args.where.refunds?.none ? [] : [refunded],
    );
    mockPaymentCount.mockResolvedValue(1);

    const result = await syncPaymentEarnings();

    expect(mockCreateEarningsFromPayment).not.toHaveBeenCalled();
    expect(result.createdCount).toBe(0);
    expect(mockReportSentryMessage).toHaveBeenCalledTimes(1);
    expect(mockReportSentryMessage.mock.calls[0][0]).toContain(
      "EARNINGS_SKIPPED_REFUNDED: 1",
    );
    expect(mockReportSentryMessage.mock.calls[0][1]).toMatchObject({
      expected: true,
      extra: { skippedRefunded: 1 },
    });
  });

  it("#1766 — a payment with tranche rows is not a candidate, so no whole-plan row can be minted", async () => {
    // A subscription accrues several ConsultantEarnings rows in one
    // transaction (one per cycle). `earnings: { none: {} }` is a row-count
    // predicate, so one tranche is enough to keep the payment out of the
    // cohort; the table stub applies it the way the database would.
    const table = [
      {
        ...healablePayment("pay-tranched", 3),
        earnings: [{ cycleOrdinal: 0 }],
      },
      { ...healablePayment("pay-bare", 3), earnings: [] },
    ];
    let served = false;
    mockPaymentFindMany.mockImplementation(
      async (args: { where: { earnings?: { none: unknown } } }) => {
        if (served) return [];
        served = true;
        return args.where.earnings?.none
          ? table.filter((p) => p.earnings.length === 0)
          : table;
      },
    );

    await syncPaymentEarnings();

    expect(mockCreateEarningsFromPayment).toHaveBeenCalledTimes(1);
    expect(mockCreateEarningsFromPayment.mock.calls[0][0].payment.id).toBe(
      "pay-bare",
    );
  });

  it("leaves every sale checkout confirmed out of the cohort, old flagged rows and new ones alike", async () => {
    // Checkout settles these earnings in its own tx; accruing them here would pay twice.
    const row = (
      id: string,
      paymentMethod: string,
      isMockPayment: boolean,
    ) => ({
      ...healablePayment(id, 3),
      paymentStatus: "SUCCEEDED",
      paymentMethod,
      isMockPayment,
      description: null,
      goodwillCoveredPaise: 0,
      earnings: [],
      organizationEarnings: [],
      refunds: [],
      disputes: [],
    });
    const table = [
      row("wallet-before", "NONE", true),
      row("wallet-now", "NONE", false),
      row("invoice-now", "NONE", false),
      row("licence-now", "NONE", false),
      row("free-now", "NONE", false),
      row("dev-mock", "CARD", true),
      // A capture whose earnings write failed is the cohort's one job.
      row("deferred-capture", "UPI", false),
    ];
    let served = false;
    mockPaymentFindMany.mockImplementation(async (args: { where: Where }) => {
      if (served) return [];
      served = true;
      return table.filter((p) => matchesWhere(p, args.where));
    });

    await syncPaymentEarnings();

    expect(
      mockCreateEarningsFromPayment.mock.calls.map(([p]) => p.payment.id),
    ).toEqual(["deferred-capture"]);
  });

  it("heals a payment nine months past the old boundary", async () => {
    servePayments([healablePayment("pay-old", 270)]);

    const result = await syncPaymentEarnings();

    expect(result.createdCount).toBe(1);
    expect(mockCreateEarningsFromPayment).toHaveBeenCalledWith(
      expect.objectContaining({ appointmentType: "CONSULTATION" }),
    );
    // Nothing to escalate: the sweep did its job.
    expect(result.pagedCount).toBe(0);
    expect(mockRecordSystemError).not.toHaveBeenCalled();
  });

  it("takes the oldest first and caps the run", async () => {
    servePayments([]);

    await syncPaymentEarnings();

    const args = mockPaymentFindMany.mock.calls[0][0];
    expect(args.orderBy).toEqual([{ createdAt: "asc" }, { id: "asc" }]);
    expect(args.take).toBeLessThanOrEqual(500);
  });

  it("stops at the per-run ceiling instead of scanning forever", async () => {
    // Every page comes back full, so only the ceiling can end the loop.
    mockPaymentFindMany.mockImplementation(async (args: { take: number }) =>
      Array.from({ length: args.take }, (_, i) =>
        healablePayment(`pay-${Math.random()}-${i}`, 400),
      ),
    );

    const result = await syncPaymentEarnings();

    expect(result.totalProcessed).toBe(500);
  });
});

// CodeRabbit r2 — the cohort read is one snapshot; a refund that lands after
// it and before the earnings write is caught by a re-check of the same
// predicate immediately before the create.
describe("a refund that lands after the cohort read", () => {
  it("is re-checked right before the create and skipped with the expected tag", async () => {
    servePayments([healablePayment("pay-late", 3)]);
    mockPaymentFindFirst.mockResolvedValue({ id: "pay-late" }); // now refunded

    const result = await syncPaymentEarnings();

    expect(mockPaymentFindFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          id: "pay-late",
          OR: expect.any(Array),
        }),
      }),
    );
    expect(mockCreateEarningsFromPayment).not.toHaveBeenCalled();
    expect(result.createdCount).toBe(0);
    expect(result.skippedCount).toBe(1);
    expect(mockReportSentryMessage).toHaveBeenCalledWith(
      "EARNINGS_SKIPPED_REFUNDED: payment(s) refunded or charged back after the cohort read; not accrued",
      expect.objectContaining({
        expected: true,
        extra: { paymentIds: ["pay-late"] },
      }),
    );
  });
});

describe("a payment nobody can ever be paid for gets escalated", () => {
  it("pages once, with the payment id as the day's dedupe key", async () => {
    servePayments([unaccruablePayment("pay-stuck", 5)]);

    const result = await syncPaymentEarnings();

    expect(result.pagedCount).toBe(1);
    expect(mockRecordSystemError).toHaveBeenCalledTimes(1);

    const call = mockRecordSystemError.mock.calls[0][0];
    expect(call.category).toBe("PAYMENT");
    expect(call.correlationId).toMatch(/^earnings-unaccrued:pay-stuck:\d{4}-/);
    expect(call.context).toEqual(
      expect.objectContaining({
        paymentId: "pay-stuck",
        appointmentId: "appt-pay-stuck",
      }),
    );
    expect(call.message).toContain("EARNINGS_UNACCRUABLE_NO_CONSULTANT");

    // And it did not pretend to heal it.
    expect(mockCreateEarningsFromPayment).not.toHaveBeenCalled();
    expect(result.skippedCount).toBe(1);
  });

  it("stays quiet when today's alert already exists", async () => {
    servePayments([unaccruablePayment("pay-stuck", 5)]);
    mockSystemEventFindMany.mockImplementation(
      async (args: { where: { correlationId: { in: string[] } } }) =>
        args.where.correlationId.in.map((correlationId) => ({
          correlationId,
        })),
    );

    const result = await syncPaymentEarnings();

    expect(result.pagedCount).toBe(0);
    expect(mockRecordSystemError).not.toHaveBeenCalled();
  });

  it("checks the whole batch's keys in one read", async () => {
    servePayments([
      unaccruablePayment("stuck-a", 5),
      unaccruablePayment("stuck-b", 90),
      unaccruablePayment("stuck-c", 400),
    ]);

    const result = await syncPaymentEarnings();

    expect(result.pagedCount).toBe(3);
    // Three durable rows, one Sentry message for the run.
    expect(mockRecordSystemError).toHaveBeenCalledTimes(3);
    expect(
      mockReportSentryMessage.mock.calls.filter(([m]) =>
        String(m).startsWith("EARNINGS_UNACCRUABLE_NO_CONSULTANT"),
      ),
    ).toHaveLength(1);
    expect(mockSystemEventFindMany).toHaveBeenCalledTimes(1);
    expect(
      mockSystemEventFindMany.mock.calls[0][0].where.correlationId.in,
    ).toHaveLength(3);
  });

  it("stamps 60 paged unaccruable rows out of the cohort so they cannot starve the healer", async () => {
    servePayments(
      Array.from({ length: 60 }, (_, i) => unaccruablePayment(`stuck-${i}`, 5)),
    );

    // One row grew earnings between the read and the stamp: its CAS misses.
    mockPaymentUpdateMany.mockResolvedValueOnce({ count: 0 });

    const result = await syncPaymentEarnings({ limit: 100 });

    expect(result.retiredCount).toBe(59);
    expect(mockPaymentUpdateMany).toHaveBeenCalledWith({
      where: expect.objectContaining({
        id: "stuck-0",
        paymentStatus: "SUCCEEDED",
        AND: [notSettledElsewhereWhere],
      }),
      data: {
        description: expect.stringMatching(
          /^REQUIRES_MANUAL_RECOVERY: EARNINGS_UNACCRUABLE_NO_CONSULTANT/,
        ),
      },
    });
    // The cohort excludes the marker, so the next run reads healable rows.
    expect(mockPaymentFindMany.mock.calls[0][0].where.AND).toEqual([
      notSettledElsewhereWhere,
    ]);
  });

  it("a lease lost while one payment is paged pages and retires nothing more", async () => {
    servePayments([
      unaccruablePayment("stuck-a", 5),
      unaccruablePayment("stuck-b", 5),
    ]);
    mockRecordSystemError.mockImplementationOnce(async () => {
      mockLease.controller.abort();
    });

    const result = await syncPaymentEarnings();

    expect(mockRecordSystemError).toHaveBeenCalledTimes(1);
    expect(result.retiredCount).toBe(0);
  });

  it("leaves a payment younger than a day alone", async () => {
    // Settlement runs after the checkout transaction commits, so a fresh
    // payment with no earnings may simply still be in flight.
    servePayments([unaccruablePayment("pay-fresh", 0)]);

    const result = await syncPaymentEarnings();

    expect(result.pagedCount).toBe(0);
    expect(mockSystemEventFindMany).not.toHaveBeenCalled();
    expect(result.skippedCount).toBe(1);
  });

  it("does not page a payment with no booking at all", async () => {
    // That cohort is `alert-orphaned-payments`', and it legitimately contains
    // the `appointmentId: null` overage side-charge, which never accrues.
    servePayments([orphanPayment("pay-orphan", 400)]);

    const result = await syncPaymentEarnings();

    expect(result.pagedCount).toBe(0);
    expect(mockRecordSystemError).not.toHaveBeenCalled();
    expect(result.skippedCount).toBe(1);
  });
});

describe("the healed case still accrues", () => {
  it("creates earnings and reports them", async () => {
    const captured = new Date(Date.now() - 39 * DAY);
    const stamped = { ...healablePayment("pay-2", 40), capturedAt: captured };
    const unstamped = healablePayment("pay-1", 2);
    servePayments([unstamped, stamped]);

    const result = await syncPaymentEarnings();

    // Each retry splits by the capture it retries: the stamped capture time,
    // or the row's creation when none was stamped. Never the time of the run.
    expect(
      mockCreateEarningsFromPayment.mock.calls.map(([params]) => params.teamAt),
    ).toEqual([unstamped.createdAt, captured]);

    expect(result.createdCount).toBe(2);
    expect(result.errorCount).toBe(0);
    expect(result.success).toBe(true);
    expect(mockCreateEarningsFromPayment).toHaveBeenCalledTimes(2);
    expect(
      mockCreateEarningsFromPayment.mock.calls[0][0].payment.appointment
        .expertProfile,
    ).toEqual({ id: CONSULTANT_PROFILE });
  });

  it("skips a payment that already grew earnings between the read and now", async () => {
    servePayments([healablePayment("pay-raced", 10)]);
    mockConsultantEarningsFindMany.mockResolvedValue([
      { paymentId: "pay-raced" },
    ]);

    const result = await syncPaymentEarnings();

    expect(result.createdCount).toBe(0);
    expect(result.skippedCount).toBe(1);
    expect(mockCreateEarningsFromPayment).not.toHaveBeenCalled();
  });
});
