/**
 * @vitest-environment node
 */

/**
 * #1708 — a PENDING payment whose gateway id the gateway does not know is a
 * terminal per-row outcome, not a run failure. Thirteen seeded rows with UUID
 * intents answered 500 on every five-minute tick for a week, occupying the
 * ticker's `failed` list so a real outage would have been invisible. The
 * route now answers 207 with an `unresolvableCount`, keeps `errors` empty,
 * and leaves 500 for a gateway that could not be reached at all. Neither case
 * writes `Payment` state (ADR 21).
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
vi.mock("@sentry/nextjs", () => ({
  getIsolationScope: undefined,
  captureException: vi.fn(),
  captureMessage: vi.fn(),
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  // #1861 P4b — reconcile-payment-status wraps each row in Sentry.withScope
  // to tag it; the mock just runs the callback against a stub scope.
  withScope: vi.fn((callback: (scope: unknown) => unknown) =>
    callback({ setTag: vi.fn(), setTags: vi.fn() }),
  ),
  getCurrentScope: vi.fn(function () {
    return { setTag: vi.fn(), setTags: vi.fn() };
  }),
  flush: vi.fn(async () => true),
  // No client unless a test binds one.
  getClient: vi.fn(() => undefined),
}));
// reportSentryError and the shared loggers capture through @sentry/core; share the one mock.
vi.mock("@sentry/core", async () => await import("@sentry/nextjs"));

vi.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: {
    $executeRaw: vi.fn().mockResolvedValue(1),
    // The closed-order cohort's ids; empty unless a test says otherwise.
    $queryRaw: vi.fn().mockResolvedValue([]),
    payment: {
      findMany: vi.fn(),
      // A row another door moved first: already confirmed.
      findUnique: vi.fn().mockResolvedValue({
        paymentStatus: "SUCCEEDED",
        capturedAt: new Date(),
      }),
      updateMany: vi.fn().mockResolvedValue({ count: 0 }),
    },
    // #1822 Q-4 — the unresolvable-row report is now deduped via a
    // SystemEvent correlationId lookup before it fires.
    systemEvent: {
      findMany: vi.fn().mockResolvedValue([]),
      findFirst: vi.fn().mockResolvedValue(null),
      updateMany: vi.fn().mockResolvedValue({ count: 0 }),
      create: vi.fn().mockResolvedValue({ id: "event-1" }),
    },
    // The row-failure claim runs its read on the transaction client: the same mocks.
    $transaction: vi.fn(async (fn: (tx: unknown) => unknown) => {
      const { default: db } = await import("../../lib/prisma");
      return fn({
        $executeRaw: vi.fn(async () => 1),
        systemEvent: db.systemEvent,
      });
    }),
    $disconnect: vi.fn(),
  },
}));

vi.mock("../../lib/cron/with-cron-lock", async () => ({
  __esModule: true,
  LONG_JOB_TTL_MS: 1,
  CronLockHeldError: class CronLockHeldError extends Error {},
  // #1822 Q-2 — cleanup-route.ts now checks `instanceof CronLockUnavailableError`
  // too; without this export the check throws on `undefined`.
  CronLockUnavailableError: class CronLockUnavailableError extends Error {},
  withCronLock: (
    await vi.importActual<typeof import("../fixtures/lock-mocks.vt")>(
      "../fixtures/lock-mocks.vt",
    )
  ).runWithLease,
}));

vi.mock("../../lib/maintenance-cron", () => ({
  assertNotInMaintenance: vi.fn(),
  MaintenanceUnavailableError: class MaintenanceUnavailableError extends Error {},
  MaintenanceActiveError: class MaintenanceActiveError extends Error {},
}));

const routeCapturedPayment = vi.hoisted(() => vi.fn());
vi.mock("../../app/api/webhooks/razorpay-dispatch", () => ({
  routeCapturedPayment: (...a: unknown[]) => routeCapturedPayment(...a),
}));
// The closed-order arm imports the capture handlers dynamically.
const closedCaptureSuccess = vi.hoisted(() => vi.fn());
const expireGatewayRefundedOrder = vi.hoisted(() => vi.fn());
const refundLateCapture = vi.hoisted(() => vi.fn());
const settleAutoRefundMarker = vi.hoisted(() => vi.fn());
vi.mock("../../lib/payments/webhooks/handlers", () => ({
  handlePaymentSuccess: (...a: unknown[]) => closedCaptureSuccess(...a),
  refundLateCapture: (...a: unknown[]) => refundLateCapture(...a),
  settleAutoRefundMarker: (...a: unknown[]) => settleAutoRefundMarker(...a),
  expireGatewayRefundedOrder: (...a: unknown[]) =>
    expireGatewayRefundedOrder(...a),
}));
// Gateway refunds are recorded through the refund webhook's handler; pinned on Postgres in the database tier.
const recordGatewayRefunds = vi.hoisted(() => vi.fn());
vi.mock("../../lib/payments/webhooks/gateway-refund-import", async () => ({
  ...(await vi.importActual<
    typeof import("../../lib/payments/webhooks/gateway-refund-import")
  >("../../lib/payments/webhooks/gateway-refund-import")),
  recordGatewayRefunds: (...a: unknown[]) => recordGatewayRefunds(...a),
}));

// #1757 — the orphan retire path is the abandoned-payments unit; pin the
// delegation, not the unit (it has its own suite).
const retireOrphanPendingPayment = vi.hoisted(() => vi.fn());
vi.mock("../../scripts/payments/cleanup-abandoned-payments", () => ({
  retireOrphanPendingPayment: (...a: unknown[]) =>
    retireOrphanPendingPayment(...a),
}));
const recordSystemEvent = vi.hoisted(() => vi.fn());
vi.mock("../../lib/enterprise/system-events", () => {
  return {
    recordSystemEvent: (...a: unknown[]) => recordSystemEvent(...a),
    recordSystemEventSafe: (...a: unknown[]) => recordSystemEvent(...a),
    recordSystemErrorSafe: (...a: unknown[]) => recordSystemEvent(...a),
    insertSystemEventsTx: async (_tx: unknown, events: unknown[]) => {
      for (const event of events) await recordSystemEvent(event);
    },
    emitSystemEventsTelemetry: () => {},
  };
});

import { reconcilePaymentStatus } from "../../scripts/payments/reconcile-payment-status";
import { resetSentryBudgetState } from "../../sentry.shared.config";
import type { NextRequest } from "next/server";
import * as Sentry from "@sentry/nextjs";
import prisma from "../../lib/prisma";
import { memTable } from "../fixtures/mem-db.vt";
import { getCleanupJobHandlers } from "../../lib/cron/cleanup-registry";
import { CaptureLockBusyError } from "../../lib/payments/webhooks/capture-lock";

const { POST } = getCleanupJobHandlers("reconcile-payment-status")!;

// The script reads Razorpay over plain `fetch`, so the pin drives that.
const mockFetch = vi.fn();
global.fetch = mockFetch as unknown as typeof fetch;

/** Razorpay answers 400 BAD_REQUEST_ERROR for an order id it has no record of. */
function razorpayUnknownId() {
  mockFetch.mockResolvedValue({
    ok: false,
    status: 400,
    json: async () => ({
      error: {
        code: "BAD_REQUEST_ERROR",
        description: "The id provided does not exist",
      },
    }),
  });
}

function razorpayCaptured(capture: Record<string, unknown>) {
  mockFetch
    .mockResolvedValueOnce({ ok: true, json: async () => ({ status: "paid" }) })
    .mockResolvedValueOnce({
      ok: true,
      json: async () => ({ items: [{ status: "captured", ...capture }] }),
    });
}

function setRazorpayEnv() {
  process.env.RAZORPAY_KEY_ID = "rzp_test_x";
  process.env.RAZORPAY_SECRET = "secret_x";
}
const mockCaptureMessage = Sentry.captureMessage as Mock;

const SECRET = "test-cron-secret";

function request(): NextRequest {
  const headers = new Headers({ authorization: `Bearer ${SECRET}` });
  return {
    headers,
    nextUrl: { searchParams: new URLSearchParams() },
  } as unknown as NextRequest;
}

const pendingRow = {
  id: "pay-1",
  paymentGateway: "RAZORPAY",
  paymentIntent: "103e6474-6cc3-4d37-9673-25af4b1dd566",
  paymentStatus: "PENDING",
  // Relative, never fixed: the row must sit inside the 7d reconcile window
  // AND below the 7d orphan cutoff (report path, not retire path). A fixed
  // date rotted past both cutoffs on 2026-09-21 and flipped this test to the
  // retire path, whose mocked helper returns undefined (500, not 207).
  createdAt: new Date(Date.now() - 2 * 24 * 60 * 60 * 1000),
  user: null,
  appointment: null,
};

let restorePaging: (() => void) | null = null;
afterEach(() => {
  restorePaging?.();
  restorePaging = null;
});

/** Keeps row-failure findings in memory and binds a Sentry client that accepts every page. */
function acceptRowFailurePages() {
  resetSentryBudgetState();
  const findings: Array<Record<string, unknown>> = [];
  const table = memTable(findings, "event");
  recordSystemEvent.mockImplementation(
    async (event: Record<string, unknown>) => {
      findings.push(event);
    },
  );
  const events = prisma.systemEvent as unknown as Record<string, Mock>;
  events.findMany.mockImplementation(table.findMany);
  events.findFirst.mockImplementation(table.findFirst);
  events.updateMany.mockImplementation(table.updateMany);
  const sent = new Set<(event: { event_id: string }, r: object) => void>();
  (Sentry.getClient as Mock).mockReturnValue({
    getDsn: () => ({}),
    getOptions: () => ({}),
    on: (_hook: string, callback: (e: { event_id: string }) => void) => {
      sent.add(callback);
      return () => sent.delete(callback);
    },
  });
  // A page goes out through the scope under its own event id, recorded on the shared capture mock.
  (Sentry.getCurrentScope as Mock).mockReturnValue({
    setTag: vi.fn(),
    setTags: vi.fn(),
    captureMessage: (
      message: string,
      _level: unknown,
      hint: { event_id: string; captureContext: unknown },
    ) => {
      mockCaptureMessage(message, hint.captureContext);
      setTimeout(() =>
        sent.forEach((cb) =>
          cb({ event_id: hint.event_id }, { statusCode: 200 }),
        ),
      );
      return hint.event_id;
    },
  });
  restorePaging = () => {
    (Sentry.getClient as Mock).mockReturnValue(undefined);
    (Sentry.getCurrentScope as Mock).mockReturnValue({
      setTag: vi.fn(),
      setTags: vi.fn(),
    });
    recordSystemEvent.mockReset();
    events.findMany.mockResolvedValue([]);
    events.findFirst.mockResolvedValue(null);
    events.updateMany.mockResolvedValue({ count: 0 });
  };
  return {
    findings,
    /** The row-failure pages sent so far, as `[message, captureContext]`. */
    pages: () =>
      mockCaptureMessage.mock.calls.filter(([message]) =>
        String(message).includes("failing in a new way"),
      ),
  };
}

describe("reconcile-payment-status — an unknown gateway id (#1708)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    process.env.CRON_SECRET = SECRET;
    setRazorpayEnv();
    // The window query answers with the row; the orphan-cohort query is empty.
    (prisma.payment.findMany as Mock)
      .mockResolvedValueOnce([pendingRow])
      .mockResolvedValueOnce([]);
  });

  it("counts an unknown order id as unresolvable and answers 207", async () => {
    razorpayUnknownId();

    const res = await POST(request());
    const body = await res.json();

    expect(res.status).toBe(207);
    expect(body.success).toBe(true);
    expect(body.errors).toEqual([]);
    expect(body.unresolvableCount).toBe(1);
    expect(body.unresolvable).toEqual(["pay-1"]);
    expect(prisma.payment.updateMany).not.toHaveBeenCalled();
    expect(mockCaptureMessage).toHaveBeenCalledTimes(1);
    expect(mockCaptureMessage).toHaveBeenCalledWith(
      expect.stringContaining("1 pending payments"),
      expect.objectContaining({
        level: "warning",
        fingerprint: ["reconcile-payment-status", "unresolvable"],
        extra: { unresolvable: ["pay-1"] },
      }),
    );
  });

  // #1822 Q-4 — the same stuck row set used to re-mint a Sentry event on
  // every tick until it resolved or aged into #1757's retire path; that is
  // what turned a second-largest issue (1,147 events, same 4 rows) into a
  // near-budget-sized cost. Reported at most once per 24h per distinct id set.
  it("does not re-report the same unresolvable id set within 24h", async () => {
    razorpayUnknownId();
    // `Once`, not a persistent override — the mock is a module-level
    // singleton shared across every test in this file, and a persistent
    // stub here would leak into later describe blocks that expect the
    // default "nothing reported yet" behaviour.
    (prisma.systemEvent.findMany as unknown as Mock).mockResolvedValueOnce([
      { context: { ids: ["pay-1"] } },
    ]);

    const res = await POST(request());
    const body = await res.json();

    expect(res.status).toBe(207);
    expect(body.unresolvableCount).toBe(1);
    expect(recordSystemEvent).not.toHaveBeenCalled();
    expect(mockCaptureMessage).not.toHaveBeenCalled();
    expect(prisma.systemEvent.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          category: "STANDING_FINDING",
          correlationId: {
            startsWith: "standing:reconcile-payment-status:unresolvable:",
          },
          createdAt: { gte: expect.any(Date) },
        },
      }),
    );
  });

  it("reports again when the id set gains an id not reported before", async () => {
    razorpayUnknownId();
    (prisma.systemEvent.findMany as unknown as Mock).mockResolvedValueOnce([
      { context: { ids: ["pay-other"] } },
    ]);

    await POST(request());

    expect(recordSystemEvent).toHaveBeenCalledTimes(1);
    expect(mockCaptureMessage).toHaveBeenCalledTimes(1);
  });

  // #1822 — replay: run 1's lookup fails (still reports, still 207); run 2
  // finds run 1's recorded correlationId and stays quiet.
  it("reports despite a failed lookup, then suppresses the replay", async () => {
    razorpayUnknownId();
    const recorded = new Set<string>();
    recordSystemEvent.mockImplementationOnce(
      async (e: { context: { ids: string[] } }) => {
        e.context.ids.forEach((id) => recorded.add(id));
      },
    );
    (prisma.systemEvent.findMany as unknown as Mock)
      .mockRejectedValueOnce(new Error("system_events unavailable"))
      .mockImplementationOnce(async () => [
        { context: { ids: [...recorded] } },
      ]);

    expect((await POST(request())).status).toBe(207);
    (prisma.payment.findMany as Mock)
      .mockResolvedValueOnce([pendingRow])
      .mockResolvedValueOnce([]);
    expect((await POST(request())).status).toBe(207);

    expect(recordSystemEvent).toHaveBeenCalledTimes(1);
    expect(mockCaptureMessage).toHaveBeenCalledTimes(1);
  });

  it("keeps a gateway that cannot be reached as a run failure — 500", async () => {
    mockFetch.mockRejectedValue(new Error("ECONNRESET"));

    const res = await POST(request());
    const body = await res.json();

    expect(res.status).toBe(500);
    expect(body.success).toBe(false);
    expect(body.errors).toHaveLength(1);
    expect(body.errors[0]).toContain("pay-1");
    expect(body.unresolvableCount).toBe(0);
    expect(prisma.payment.updateMany).not.toHaveBeenCalled();
    expect(mockCaptureMessage).not.toHaveBeenCalled();
  });
});

/**
 * #1757 — a PENDING row nothing can claim (no `expiresAt`, no tentative hold,
 * so abandoned-payments never selects it) was re-reported every five minutes
 * for the same ids (FAMILIARISE_WEB-4P). Past the orphan age an unknown-id
 * answer now retires it through the abandoned-payments unit and reports once;
 * a younger one keeps the report-only behaviour.
 */
describe("reconcile-payment-status — orphan PENDING rows are retired (#1757)", () => {
  const DAY = 24 * 60 * 60 * 1000;
  const oldRow = {
    ...pendingRow,
    id: "pay-old",
    createdAt: new Date(Date.now() - 10 * DAY),
  };
  const youngRow = {
    ...pendingRow,
    id: "pay-young",
    createdAt: new Date(Date.now() - 1 * DAY),
  };

  beforeEach(() => {
    vi.clearAllMocks();
    process.env.CRON_SECRET = SECRET;
    setRazorpayEnv();
    razorpayUnknownId();
    retireOrphanPendingPayment.mockResolvedValue({
      outcome: "retired",
      errors: [],
    });
  });

  it("10-day-old → retired via the helper + SystemEvent; 1-day-old → reported only", async () => {
    (prisma.payment.findMany as Mock)
      .mockResolvedValueOnce([youngRow])
      .mockResolvedValueOnce([oldRow]);

    const res = await POST(request());
    const body = await res.json();

    expect(res.status).toBe(207);
    expect(body.success).toBe(true);
    expect(body.retiredCount).toBe(1);
    expect(body.unresolvableCount).toBe(1);
    expect(retireOrphanPendingPayment).toHaveBeenCalledTimes(1);
    // The order the gateway was asked about rides along, so a row re-minted since is not retired.
    expect(retireOrphanPendingPayment).toHaveBeenCalledWith(
      "pay-old",
      pendingRow.paymentIntent,
    );
    // The row is never written directly here — the helper owns the CAS.
    expect(prisma.payment.updateMany).not.toHaveBeenCalled();
    // #1822 Q-4 — the retire helper's own SystemEvent, plus a second one this
    // run writes to dedupe the unresolvable-row report (see below).
    expect(recordSystemEvent).toHaveBeenCalledTimes(2);
    expect(recordSystemEvent.mock.calls).toEqual(
      expect.arrayContaining([
        [
          expect.objectContaining({
            category: "PAYMENT",
            message: expect.stringContaining("PAYMENT_ORPHAN_RETIRED: pay-old"),
          }),
        ],
        [
          expect.objectContaining({
            category: "STANDING_FINDING",
            correlationId: expect.stringContaining(
              "standing:reconcile-payment-status:unresolvable:",
            ),
          }),
        ],
      ]),
    );
    // One Sentry message for the retired ids and one for the reported ids.
    const messages = mockCaptureMessage.mock.calls.map(([m]) => String(m));
    expect(messages).toEqual(
      expect.arrayContaining([
        expect.stringContaining("retired 1 orphan"),
        expect.stringContaining("1 pending payments"),
      ]),
    );
    expect(mockCaptureMessage).toHaveBeenCalledTimes(2);
  });
});

describe("reconcile-payment-status — SUCCEEDED routes through routeCapturedPayment", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    process.env.CRON_SECRET = SECRET;
    setRazorpayEnv();
    routeCapturedPayment.mockResolvedValue(undefined);
  });

  it("routes a captured payment with booking notes through routeCapturedPayment instead of direct status stamp", async () => {
    const bookingRow = {
      ...pendingRow,
      id: "pay-ok",
      paymentIntent: "order_1905",
      appointmentId: "appt-1905",
      appointment: { id: "appt-1905", slotsOfAppointment: [] },
    };
    (prisma.payment.findMany as Mock)
      .mockResolvedValueOnce([bookingRow])
      .mockResolvedValueOnce([]);
    razorpayCaptured({
      id: "pay_1905",
      amount: 50000,
      notes: { appointmentId: "appt-1905", expertProfileId: "cp-1" },
    });

    const res = await POST(request());
    const body = await res.json();

    expect(res.status).toBe(207);
    expect(body.reconciledCount).toBe(1);
    expect(routeCapturedPayment).toHaveBeenCalledWith({
      orderId: "order_1905",
      gatewayPaymentId: "pay_1905",
      notes: { appointmentId: "appt-1905", expertProfileId: "cp-1" },
      amountPaise: 50000,
      refundedAtGatewayPaise: 0,
      captureTime: { kind: "payment_started", decidesLate: true },
    });
    expect(prisma.payment.updateMany).not.toHaveBeenCalled();
  });

  it("never routes a paid order whose only payment Razorpay refunded in full", async () => {
    const bookingRow = {
      ...pendingRow,
      id: "pay-refunded",
      paymentIntent: "order_refunded",
      appointmentId: "appt-refunded",
      appointment: { id: "appt-refunded", slotsOfAppointment: [] },
    };
    (prisma.payment.findMany as Mock)
      .mockResolvedValueOnce([bookingRow])
      .mockResolvedValueOnce([]);
    mockFetch
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({ status: "paid" }),
      })
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          items: [
            {
              id: "pay_refunded",
              status: "refunded",
              amount: 50000,
              amount_refunded: 50000,
              notes: {},
            },
          ],
        }),
      });

    const res = await POST(request());
    const body = await res.json();

    expect(routeCapturedPayment).not.toHaveBeenCalled();
    expect(prisma.payment.updateMany).not.toHaveBeenCalled();
    expect(body).toMatchObject({ skippedCount: 1, reconciledCount: 0 });
  });

  it("refuses to stamp SUCCEEDED and records PAYMENT_RECONCILE_MISSING_BOOKING_CONTEXT when a booking lacks appointment and notes", async () => {
    const orphanRow = {
      ...pendingRow,
      id: "pay-no-ctx",
      paymentIntent: "order_no_ctx",
      appointmentId: null,
      appointment: null,
    };
    (prisma.payment.findMany as Mock)
      .mockResolvedValueOnce([orphanRow])
      .mockResolvedValueOnce([]);
    razorpayCaptured({ id: "pay_no_ctx", amount: 50000, notes: {} });

    const res = await POST(request());
    const body = await res.json();

    expect(res.status).toBe(500);
    expect(body.reconciledCount).toBe(0);
    expect(routeCapturedPayment).not.toHaveBeenCalled();
    expect(prisma.payment.updateMany).not.toHaveBeenCalled();
    expect(recordSystemEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        category: "PAYMENT",
        message: expect.stringContaining(
          "PAYMENT_RECONCILE_MISSING_BOOKING_CONTEXT:",
        ),
      }),
    );
  });
});

// The rail comes from the row and the order, and only an answer naming the id means "unknown order".
describe("reconcile-payment-status — rows decide, and a bare 400 is not an unknown order", () => {
  const DAY = 24 * 60 * 60 * 1000;

  beforeEach(() => {
    vi.clearAllMocks();
    process.env.CRON_SECRET = SECRET;
    setRazorpayEnv();
  });

  it("never retires a 10-day-old PENDING row on a 400 that does not name the id", async () => {
    (prisma.payment.findMany as Mock)
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([
        {
          ...pendingRow,
          id: "pay-old",
          createdAt: new Date(Date.now() - 10 * DAY),
        },
      ]);
    mockFetch.mockResolvedValue({
      ok: false,
      status: 400,
      json: async () => ({
        error: {
          code: "BAD_REQUEST_ERROR",
          description: "Request failed. Please try after sometime.",
        },
      }),
    });

    const res = await POST(request());
    const body = await res.json();

    expect(res.status).toBe(500);
    expect(body.errors[0]).toContain("pay-old");
    expect(body.retiredCount).toBe(0);
    expect(body.unresolvableCount).toBe(0);
    expect(retireOrphanPendingPayment).not.toHaveBeenCalled();
  });

  it("drives an overage side payment whose captured payment carries no notes, with the order's notes", async () => {
    (prisma.payment.findMany as Mock)
      .mockResolvedValueOnce([
        {
          ...pendingRow,
          id: "pay-side",
          paymentIntent: "order_side",
          parentPaymentId: "pay-parent",
        },
      ])
      .mockResolvedValueOnce([]);
    mockFetch
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          status: "paid",
          notes: { type: "overage_member" },
        }),
      })
      .mockResolvedValueOnce({
        ok: true,
        // Razorpay answers an empty notes map as an array.
        json: async () => ({
          items: [
            {
              status: "captured",
              id: "pay_side_1",
              amount: 12950,
              notes: [],
              created_at: 1_764_000_000,
            },
          ],
        }),
      });

    const res = await POST(request());

    expect(res.status).toBe(207);
    expect(routeCapturedPayment).toHaveBeenCalledWith({
      orderId: "order_side",
      gatewayPaymentId: "pay_side_1",
      notes: { type: "overage_member" },
      amountPaise: 12950,
      refundedAtGatewayPaise: 0,
      captureTime: {
        kind: "payment_started",
        at: new Date(1_764_000_000 * 1000),
        decidesLate: true,
      },
    });
  });
});

// Rows marked for manual recovery and pre-mint rows are never reconciled.
describe("reconcile-payment-status — manual-recovery rows and pre-mint rows", () => {
  const findMany = prisma.payment.findMany as Mock;
  const updateMany = prisma.payment.updateMany as Mock;

  beforeEach(() => {
    vi.clearAllMocks();
    process.env.CRON_SECRET = SECRET;
    setRazorpayEnv();
    updateMany.mockResolvedValue({ count: 1 });
  });

  it("excludes stamped and pre-mint rows from both cohorts, so neither is touched again", async () => {
    findMany.mockResolvedValueOnce([]).mockResolvedValueOnce([]);

    await POST(request());

    for (const [query] of findMany.mock.calls) {
      expect(query.where.AND).toEqual(
        expect.arrayContaining([
          {
            NOT: expect.arrayContaining([
              { paymentIntent: { startsWith: "premint_" } },
            ]),
          },
          {
            OR: [
              { description: null },
              {
                NOT: {
                  description: { startsWith: "REQUIRES_MANUAL_RECOVERY:" },
                },
              },
            ],
          },
        ]),
      );
    }
    expect(findMany).toHaveBeenCalledTimes(2);
    expect(updateMany).not.toHaveBeenCalled();
  });
});

describe("payment polling progress after interrupted runs", () => {
  it("rotates unchanged pending records so all 25 are polled in three bounded runs", async () => {
    setRazorpayEnv();
    const rows = Array.from({ length: 25 }, (_, i) => ({
      ...pendingRow,
      id: `p_${String(i).padStart(2, "0")}`,
      paymentIntent: `order_${i}`,
      lastReconciledAt: null as Date | null,
    }));
    const findMany = prisma.payment.findMany as Mock;
    findMany
      .mockReset()
      .mockImplementation(
        async (q: { where: { paymentGateway?: string }; take: number }) =>
          q.where.paymentGateway
            ? [...rows]
                .sort(
                  (a, b) =>
                    (a.lastReconciledAt?.getTime() ?? 0) -
                      (b.lastReconciledAt?.getTime() ?? 0) ||
                    (a.id < b.id ? -1 : 1),
                )
                .slice(0, q.take)
            : [],
      );
    const stamp = prisma.$executeRaw as Mock;
    stamp
      .mockClear()
      .mockImplementation(async (_sql: TemplateStringsArray, id: string) => {
        const row = rows.find((r) => r.id === id);
        if (row) row.lastReconciledAt = new Date();
        return 1;
      });
    mockFetch.mockReset().mockResolvedValue({
      ok: true,
      json: async () => ({ status: "created" }),
    });
    for (let i = 0; i < 3; i++) await reconcilePaymentStatus({ limit: 10 });
    expect(new Set(mockFetch.mock.calls.map(([url]) => url)).size).toBe(25);
    expect(stamp).toHaveBeenCalledTimes(30);
    stamp.mockResolvedValue(1);
  });

  it("does not poll or rotate candidates when the execution budget was already exhausted", async () => {
    (prisma.payment.findMany as Mock)
      .mockReset()
      .mockResolvedValueOnce([pendingRow])
      .mockResolvedValueOnce([]);
    mockFetch.mockClear();
    (prisma.$executeRaw as Mock).mockClear();
    await reconcilePaymentStatus({ startedAt: Date.now() - 20_000 });
    expect(mockFetch).not.toHaveBeenCalled();
    expect(prisma.$executeRaw).not.toHaveBeenCalled();
  });

  it("does not start a gateway read with under 3 s of budget left, leaving the row unstamped", async () => {
    setRazorpayEnv();
    (prisma.payment.findMany as Mock)
      .mockReset()
      .mockResolvedValueOnce([pendingRow])
      .mockResolvedValueOnce([]);
    mockFetch.mockReset().mockResolvedValue({
      ok: true,
      json: async () => ({ status: "created" }),
    });
    (prisma.$executeRaw as Mock).mockClear();
    const result = await reconcilePaymentStatus({
      startedAt: Date.now() - 14_000,
    });
    expect(mockFetch).not.toHaveBeenCalled();
    expect(prisma.$executeRaw).not.toHaveBeenCalled();
    expect(result.totalProcessed).toBe(0);
  });

  it("rotates attempted timeouts and ordinary gateway errors", async () => {
    setRazorpayEnv();
    const timedOut = {
      ...pendingRow,
      id: "pay-a-timeout",
      paymentIntent: "o1",
    };
    const failed = { ...pendingRow, id: "pay-b-500", paymentIntent: "o2" };
    (prisma.payment.findMany as Mock)
      .mockReset()
      .mockResolvedValueOnce([timedOut, failed])
      .mockResolvedValueOnce([]);
    mockFetch
      .mockReset()
      .mockRejectedValueOnce(
        Object.assign(new Error("The operation was aborted due to timeout"), {
          name: "TimeoutError",
        }),
      )
      .mockResolvedValueOnce({
        ok: false,
        status: 500,
        json: async () => ({ error: { description: "server error" } }),
      });
    const stamp = (prisma.$executeRaw as Mock).mockClear();
    const result = await reconcilePaymentStatus();
    expect(mockFetch).toHaveBeenCalledTimes(2);
    expect(stamp.mock.calls.map((c) => c[1])).toEqual([
      "pay-a-timeout",
      "pay-b-500",
    ]);
    expect(result.errors).toEqual([
      expect.stringContaining("pay-a-timeout"),
      expect.stringContaining("pay-b-500"),
    ]);
  });

  it("reaches later payments when each attempted lookup consumes the entire run budget", async () => {
    setRazorpayEnv();
    let now = Date.now();
    const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
    const rows = Array.from({ length: 3 }, (_, i) => ({
      ...pendingRow,
      id: `slow-${i}`,
      paymentIntent: `order_slow_${i}`,
      lastReconciledAt: null as Date | null,
    }));
    const findMany = prisma.payment.findMany as Mock;
    const stamp = prisma.$executeRaw as Mock;
    try {
      findMany
        .mockReset()
        .mockImplementation(
          async (query: {
            where: { paymentGateway?: string };
            take: number;
          }) =>
            query.where.paymentGateway
              ? [...rows]
                  .sort(
                    (a, b) =>
                      (a.lastReconciledAt?.getTime() ?? 0) -
                        (b.lastReconciledAt?.getTime() ?? 0) ||
                      (a.id < b.id ? -1 : 1),
                  )
                  .slice(0, query.take)
              : [],
        );
      stamp
        .mockClear()
        .mockImplementation(async (_sql: TemplateStringsArray, id: string) => {
          const row = rows.find((candidate) => candidate.id === id);
          if (row) row.lastReconciledAt = new Date(now);
          return 1;
        });
      mockFetch.mockReset().mockImplementation(async () => {
        now += 16_000;
        throw Object.assign(new Error("gateway lookup timed out"), {
          name: "TimeoutError",
        });
      });
      for (let run = 0; run < 3; run++) {
        const result = await reconcilePaymentStatus({ limit: 1 });
        expect(result.success).toBe(false);
        expect(result.totalProcessed).toBe(1);
        now += 15 * 60 * 1000;
      }
      expect(new Set(mockFetch.mock.calls.map(([url]) => url)).size).toBe(3);
      expect(stamp.mock.calls.map((call) => call[1])).toEqual([
        "slow-0",
        "slow-1",
        "slow-2",
      ]);
    } finally {
      clock.mockRestore();
      stamp.mockReset().mockResolvedValue(1);
    }
  });
});

describe("reconcile-payment-status — a capture another door is confirming", () => {
  const lockTimeout = () =>
    Object.assign(new Error("canceling statement due to lock timeout"), {
      name: "DriverAdapterError",
      cause: { kind: "postgres", code: "55P03", originalCode: "55P03" },
    });

  beforeEach(() => {
    vi.clearAllMocks();
    setRazorpayEnv();
  });

  /** A stale PENDING booking payment the gateway reports captured. */
  function routedCapture() {
    (prisma.payment.findMany as Mock)
      .mockResolvedValueOnce([
        {
          ...pendingRow,
          id: "pay-held",
          paymentIntent: "order_held",
          appointmentId: "appt-held",
          appointment: { id: "appt-held" },
        },
      ])
      .mockResolvedValueOnce([]);
    razorpayCaptured({ id: "pay_held", amount: 50000, notes: {} });
  }

  /** A closed (EXPIRED) booking order the gateway holds a capture for, listed with `items`. */
  function closedOrderCapture(
    items: Record<string, unknown>[] = [
      {
        id: "pay_closed",
        status: "captured",
        amount: 50000,
        currency: "INR",
        notes: {},
      },
    ],
  ) {
    (prisma.$queryRaw as Mock).mockResolvedValueOnce([{ id: "pay-closed" }]);
    (prisma.payment.findMany as Mock)
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([
        {
          ...pendingRow,
          id: "pay-closed",
          paymentIntent: "order_closed",
          paymentStatus: "EXPIRED",
          parentPaymentId: null,
          appointmentId: "appt-closed",
          appointment: { id: "appt-closed" },
        },
      ]);
    mockFetch.mockResolvedValueOnce({
      ok: true,
      json: async () => ({ items }),
    });
  }

  it("still re-reads a closed order whose listed attempts do not all carry a currency, an absent one read as INR", async () => {
    closedOrderCapture([
      { id: "pay_failed", status: "failed", amount: 50000, notes: {} },
      { id: "pay_closed", status: "captured", amount: 50000, notes: {} },
    ]);

    await reconcilePaymentStatus();

    expect(closedCaptureSuccess).toHaveBeenCalledTimes(1);
    expect(closedCaptureSuccess.mock.calls[0][4]).toMatchObject({
      currency: undefined,
    });
  });

  it("skips a routed capture held by another door, with no error and no Sentry event", async () => {
    routedCapture();
    routeCapturedPayment.mockRejectedValueOnce(
      new CaptureLockBusyError("order_held"),
    );

    const result = await reconcilePaymentStatus();

    expect(routeCapturedPayment).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({ skippedCount: 1, reconciledCount: 0 });
    expect(result.errors).toEqual([]);
    expect(Sentry.captureException).not.toHaveBeenCalled();
  });

  it("counts a capture the pipeline parks as skipped, not as a payment found succeeded", async () => {
    routedCapture();
    routeCapturedPayment.mockResolvedValueOnce("parked_not_inr");

    const result = await reconcilePaymentStatus();

    expect(result).toMatchObject({
      skippedCount: 1,
      reconciledCount: 0,
      succeededCount: 0,
    });
  });

  it("counts a routed capture's lock timeout from a later statement as a pipeline failure", async () => {
    routedCapture();
    routeCapturedPayment.mockRejectedValueOnce(lockTimeout());

    const result = await reconcilePaymentStatus();

    expect(result).toMatchObject({ skippedCount: 0, reconciledCount: 0 });
    expect(result.errors).toEqual([
      expect.stringContaining("Payment pay-held: canceling statement"),
    ]);
  });

  it("skips a closed order's capture held by another door instead of counting a refund failure", async () => {
    closedOrderCapture();
    closedCaptureSuccess.mockRejectedValueOnce(
      new CaptureLockBusyError("order_closed"),
    );

    const result = await reconcilePaymentStatus();

    expect(closedCaptureSuccess).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({ skippedCount: 1, reconciledCount: 0 });
    expect(result.errors).toEqual([]);
    expect(Sentry.captureException).not.toHaveBeenCalled();
  });

  it("leaves a closed order held by another door unstamped, so its last read is not lost", async () => {
    closedOrderCapture();
    closedCaptureSuccess.mockRejectedValueOnce(
      new CaptureLockBusyError("order_closed"),
    );
    const stamp = (prisma.$executeRaw as Mock).mockClear();

    await reconcilePaymentStatus();

    expect(closedCaptureSuccess).toHaveBeenCalledTimes(1);
    expect(stamp.mock.calls.map((c) => c[1])).not.toContain("pay-closed");
  });

  it("counts a closed order's lock timeout from a later statement as a refund failure", async () => {
    closedOrderCapture();
    closedCaptureSuccess.mockRejectedValueOnce(lockTimeout());

    const result = await reconcilePaymentStatus();

    expect(result).toMatchObject({ skippedCount: 0, reconciledCount: 0 });
    expect(result.errors).toEqual([
      expect.stringContaining("Payment pay-closed: late capture not refunded"),
    ]);
  });

  it("pages a closed order's refund failure once across three ticks and counts the two repeats", async () => {
    const paging = acceptRowFailurePages();

    const runs = [];
    for (let tick = 0; tick < 3; tick++) {
      closedOrderCapture();
      closedCaptureSuccess.mockRejectedValueOnce(lockTimeout());
      runs.push(await reconcilePaymentStatus());
    }

    expect(paging.pages()).toHaveLength(1);
    expect(runs.map((r) => r.repeatFailures)).toEqual([0, 1, 1]);
  });
});

describe("reconcile-payment-status — missing Razorpay credentials fail the run", () => {
  const findMany = prisma.payment.findMany as Mock;

  beforeEach(() => {
    vi.clearAllMocks();
    process.env.CRON_SECRET = SECRET;
    delete process.env.RAZORPAY_KEY_ID;
    delete process.env.RAZORPAY_SECRET;
    findMany.mockReset();
    mockFetch.mockReset();
  });
  afterEach(setRazorpayEnv);

  it("answers 500 for a stale Razorpay row it cannot read, with no gateway call, write or Sentry event", async () => {
    findMany.mockResolvedValueOnce([pendingRow]).mockResolvedValueOnce([]);

    const res = await POST(request());
    const body = await res.json();

    expect(res.status).toBe(500);
    expect(body.success).toBe(false);
    expect(body.errors[0]).toContain(
      "Razorpay credentials not configured: 1 Razorpay payment(s) not read",
    );
    expect(mockFetch).not.toHaveBeenCalled();
    expect(prisma.payment.updateMany).not.toHaveBeenCalled();
    expect(mockCaptureMessage).not.toHaveBeenCalled();
  });

  it("answers 500 for a closed order it cannot re-read", async () => {
    (prisma.$queryRaw as Mock).mockResolvedValueOnce([{ id: "pay-closed" }]);
    findMany
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([
        {
          ...pendingRow,
          id: "pay-closed",
          paymentIntent: "order_closed",
          paymentStatus: "EXPIRED",
        },
      ]);

    const res = await POST(request());

    expect(res.status).toBe(500);
    expect((await res.json()).errors).toEqual([
      expect.stringContaining("Razorpay credentials not configured"),
    ]);
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it("stays a success when there is nothing to read", async () => {
    findMany.mockResolvedValueOnce([]).mockResolvedValueOnce([]);

    const res = await POST(request());

    expect(res.status).toBe(200);
    expect((await res.json()).success).toBe(true);
  });
});

describe("reconcile-payment-status — a capture the pipeline does not confirm is paged by id", () => {
  const findMany = prisma.payment.findMany as Mock;

  beforeEach(() => {
    vi.clearAllMocks();
    process.env.CRON_SECRET = SECRET;
    setRazorpayEnv();
    findMany.mockReset();
    mockFetch.mockReset();
  });

  /** A stale PENDING row the gateway reports captured. */
  function captured(row: Record<string, unknown>) {
    findMany.mockResolvedValueOnce([row]).mockResolvedValueOnce([]);
    razorpayCaptured({ id: "pay_gw", amount: 50000, notes: {} });
  }

  it("pages a pipeline failure once by payment id and counts the repeat", async () => {
    const paging = acceptRowFailurePages();
    const bodies = [];
    for (let tick = 0; tick < 2; tick++) {
      captured({
        ...pendingRow,
        id: "pay-unconfirmed",
        paymentIntent: "order_unconfirmed",
        appointment: { id: "appt-unconfirmed" },
      });
      routeCapturedPayment.mockRejectedValueOnce(
        new Error("ledger write failed"),
      );
      const res = await POST(request());
      expect(res.status).toBe(500);
      bodies.push(await res.json());
    }

    expect(paging.pages()).toHaveLength(1);
    expect(JSON.stringify(paging.pages()[0])).toContain("pay-unconfirmed");
    expect(bodies.map((b) => [b.newFailures, b.repeatFailures])).toEqual([
      [1, 0],
      [0, 1],
    ]);
  });

  it("pages a capture with no booking context once, beside its SystemEvent", async () => {
    const paging = acceptRowFailurePages();
    captured({
      ...pendingRow,
      id: "pay-no-ctx",
      paymentIntent: "order_no_ctx",
    });

    const res = await POST(request());

    expect(res.status).toBe(500);
    expect(routeCapturedPayment).not.toHaveBeenCalled();
    expect(paging.pages()).toHaveLength(1);
    expect(JSON.stringify(paging.pages()[0])).toContain("pay-no-ctx");
    expect(paging.findings).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          message: expect.stringContaining(
            "PAYMENT_RECONCILE_MISSING_BOOKING_CONTEXT:",
          ),
        }),
      ]),
    );
  });
});

describe("reconcile-payment-status — a capture older than the reconcile window", () => {
  const DAY = 24 * 60 * 60 * 1000;
  const findMany = prisma.payment.findMany as Mock;
  const lateRow = {
    ...pendingRow,
    id: "pay-late",
    paymentIntent: "order_late",
    appointment: { id: "appt-late" },
    createdAt: new Date(Date.now() - 10 * DAY),
  };
  /** The window cohort is empty and the orphan cohort holds the row. */
  const pastWindow = (rows: unknown[]) =>
    findMany.mockResolvedValueOnce([]).mockResolvedValueOnce(rows);
  const capturedLate = () =>
    razorpayCaptured({
      id: "pay_late",
      amount: 50000,
      notes: {},
      created_at: 1_764_000_000,
    });

  beforeEach(() => {
    vi.clearAllMocks();
    process.env.CRON_SECRET = SECRET;
    setRazorpayEnv();
    findMany.mockReset();
    mockFetch.mockReset();
    routeCapturedPayment.mockResolvedValue(undefined);
  });

  it("routes it through late-capture handling, pages it once and answers 207", async () => {
    const paging = acceptRowFailurePages();
    // Another door holds the order on the first run; the second routes it; then it has left the cohort.
    pastWindow([lateRow]);
    capturedLate();
    routeCapturedPayment.mockRejectedValueOnce(
      new CaptureLockBusyError("order_late"),
    );
    const first = await reconcilePaymentStatus();
    pastWindow([lateRow]);
    capturedLate();
    const res = await POST(request());
    const second = await res.json();
    pastWindow([]);
    const third = await reconcilePaymentStatus();

    expect(res.status).toBe(207);
    expect(second).toMatchObject({
      capturedOutsideWindow: ["pay-late"],
      succeededCount: 1,
      errors: [],
    });
    expect(routeCapturedPayment).toHaveBeenCalledTimes(2);
    expect(routeCapturedPayment).toHaveBeenLastCalledWith(
      expect.objectContaining({
        orderId: "order_late",
        gatewayPaymentId: "pay_late",
        amountPaise: 50000,
        captureTime: {
          kind: "payment_started",
          at: new Date(1_764_000_000 * 1000),
          decidesLate: true,
        },
      }),
    );
    expect(prisma.payment.updateMany).not.toHaveBeenCalled();
    expect([first, second, third].map((r) => r.repeatFailures)).toEqual([
      0, 1, 0,
    ]);
    expect(paging.pages()).toHaveLength(1);
    expect(JSON.stringify(paging.pages()[0])).toContain(
      "older than the reconcile window",
    );
  });

  describe("a capture refunded by hand at Razorpay before any door confirmed it", () => {
    const refundedInPart = () =>
      razorpayCaptured({
        id: "pay_late",
        amount: 50000,
        amount_refunded: 20000,
        notes: {},
        created_at: 1_764_000_000,
      });
    /** The order is paid, and its only payment was captured and then refunded in full. */
    const refundedInFull = () =>
      mockFetch
        .mockResolvedValueOnce({
          ok: true,
          json: async () => ({ status: "paid" }),
        })
        .mockResolvedValueOnce({
          ok: true,
          json: async () => ({
            items: [
              {
                id: "pay_late",
                status: "refunded",
                captured: true,
                amount: 50000,
                amount_refunded: 50000,
                notes: {},
              },
            ],
          }),
        });
    const handRefundAlerts = () =>
      mockCaptureMessage.mock.calls.filter(([m]) =>
        String(m).includes("refunded at Razorpay before"),
      );

    beforeEach(() => {
      expireGatewayRefundedOrder.mockResolvedValue(true);
      closedCaptureSuccess.mockResolvedValue("captured_after_release");
      recordGatewayRefunds.mockResolvedValue({ pendingAtGateway: false });
    });

    it.each([
      ["past the window", () => pastWindow([lateRow])],
      [
        "inside the window",
        () =>
          findMany
            .mockResolvedValueOnce([
              { ...lateRow, createdAt: new Date(Date.now() - DAY) },
            ])
            .mockResolvedValueOnce([]),
      ],
    ])(
      "closes one %s as refunded: the order expires, the capture is recorded, the rest refunded, and ops alerted once",
      async (_when, cohort) => {
        cohort();
        refundedInPart();
        const res = await POST(request());
        const body = await res.json();
        // Settled, the row has left the cohort.
        findMany.mockResolvedValueOnce([]).mockResolvedValueOnce([]);
        await reconcilePaymentStatus();

        expect(res.status).toBe(207);
        expect(body).toMatchObject({
          handRefunded: ["pay-late"],
          capturedOutsideWindow: [],
          succeededCount: 0,
          errors: [],
        });
        expect(routeCapturedPayment).not.toHaveBeenCalled();
        expect(expireGatewayRefundedOrder).toHaveBeenCalledWith(
          "pay-late",
          "order_late",
        );
        expect(closedCaptureSuccess).toHaveBeenCalledWith(
          "order_late",
          {},
          50000,
          "pay_late",
          { deferLateCaptureRefund: true, currency: undefined },
        );
        expect(recordGatewayRefunds).toHaveBeenCalledWith(
          "order_late",
          "pay_late",
          expect.any(Number),
        );
        expect(refundLateCapture).toHaveBeenCalledWith(
          expect.objectContaining({
            paymentId: "pay-late",
            amountPaise: 30000,
            gatewayPaymentId: "pay_late",
          }),
        );
        expect(handRefundAlerts()).toHaveLength(1);
        expect(JSON.stringify(handRefundAlerts()[0])).toContain("pay-late");
      },
    );

    it("closes one refunded in full the same way, refunding nothing more", async () => {
      pastWindow([lateRow]);
      refundedInFull();

      const body = await (await POST(request())).json();

      expect(body.handRefunded).toEqual(["pay-late"]);
      expect(expireGatewayRefundedOrder).toHaveBeenCalledWith(
        "pay-late",
        "order_late",
      );
      expect(closedCaptureSuccess).toHaveBeenCalledWith(
        "order_late",
        {},
        50000,
        "pay_late",
        expect.objectContaining({ deferLateCaptureRefund: true }),
      );
      expect(refundLateCapture).not.toHaveBeenCalled();
      expect(settleAutoRefundMarker).toHaveBeenCalledWith("pay-late");
      expect(handRefundAlerts()).toHaveLength(1);
    });

    it("leaves a row another door moved first to that door", async () => {
      pastWindow([lateRow]);
      refundedInPart();
      expireGatewayRefundedOrder.mockResolvedValueOnce(false);

      const body = await (await POST(request())).json();

      expect(body.handRefunded).toEqual([]);
      expect(closedCaptureSuccess).not.toHaveBeenCalled();
      expect(handRefundAlerts()).toHaveLength(0);
    });
  });

  it("routes a capture with nothing refunded", async () => {
    pastWindow([lateRow]);
    razorpayCaptured({
      id: "pay_late",
      amount: 50000,
      amount_refunded: 0,
      notes: {},
    });

    await reconcilePaymentStatus();

    expect(routeCapturedPayment).toHaveBeenCalledTimes(1);
  });

  it("pages a past-window capture with no booking context once, without failing either run", async () => {
    const paging = acceptRowFailurePages();
    const bodies = [];
    for (let tick = 0; tick < 2; tick++) {
      pastWindow([{ ...lateRow, appointment: null }]);
      capturedLate();
      const res = await POST(request());
      expect(res.status).toBe(207);
      bodies.push(await res.json());
    }

    expect(routeCapturedPayment).not.toHaveBeenCalled();
    expect(bodies.map((b) => [b.errors, b.capturedOutsideWindow])).toEqual([
      [[], ["pay-late"]],
      [[], ["pay-late"]],
    ]);
    // The window finding and the missing-context finding repeat; neither pages again.
    expect(bodies[1].repeatFailures).toBe(2);
    expect(paging.pages()).toHaveLength(1);
    expect(JSON.stringify(paging.pages()[0])).toContain(
      "without linked appointment or creation notes",
    );
  });

  it("pages a past-window capture the pipeline rejects without failing the run", async () => {
    const paging = acceptRowFailurePages();
    pastWindow([lateRow]);
    capturedLate();
    routeCapturedPayment.mockRejectedValueOnce(
      new Error("ledger write failed"),
    );

    const res = await POST(request());
    const body = await res.json();

    expect(res.status).toBe(207);
    expect(body).toMatchObject({
      success: true,
      errors: [],
      capturedOutsideWindow: ["pay-late"],
    });
    expect(paging.pages()).toHaveLength(1);
    expect(JSON.stringify(paging.pages()[0])).toContain("ledger write failed");
  });

  it.each([
    [
      "paid, with its payment refunded",
      () =>
        mockFetch
          .mockResolvedValueOnce({
            ok: true,
            json: async () => ({ status: "paid" }),
          })
          .mockResolvedValueOnce({
            ok: true,
            json: async () => ({
              items: [{ id: "pay_late", status: "refunded", amount: 50000 }],
            }),
          }),
    ],
    [
      "created",
      () =>
        mockFetch.mockResolvedValueOnce({
          ok: true,
          json: async () => ({ status: "created" }),
        }),
    ],
  ])(
    "leaves an order %s alone, unrouted and unpaged",
    async (_case, answer) => {
      pastWindow([lateRow]);
      answer();

      const res = await POST(request());
      const body = await res.json();

      expect(res.status).toBe(200);
      expect(body).toMatchObject({
        capturedOutsideWindow: [],
        skippedCount: 1,
      });
      expect(routeCapturedPayment).not.toHaveBeenCalled();
      expect(mockCaptureMessage).not.toHaveBeenCalled();
    },
  );
});
