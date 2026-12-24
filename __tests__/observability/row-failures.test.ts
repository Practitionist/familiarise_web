/**
 * @vitest-environment node
 */

/**
 * The once-per-failure report a refund sweep sends, through the real Sentry
 * client and `beforeSend` over a fake HTTP layer. A failure is remembered only
 * once Sentry accepted its page; until then it stays pending and a later run
 * pages it, even when it does not recur. A change of gateway status is a new
 * kind, and two overlapping reporters page once.
 */

import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  expect,
  it,
  vi,
  type Mock,
} from "vitest";
vi.mock("../../lib/prisma", async () => {
  const { memTable } =
    await vi.importActual<typeof import("../fixtures/mem-db")>(
      "../fixtures/mem-db",
    );
  const rows: Array<Record<string, unknown>> = [];
  const table = memTable(rows, "event");
  const state: { open: number; afterRead?: () => void } = { open: 0 };
  /** Reads wait a moment, so two overlapping reporters both read before either writes. */
  const systemEvent = {
    ...table,
    findMany: async (args: Parameters<typeof table.findMany>[0]) => {
      const found = await table.findMany(args);
      await new Promise((resolve) => setTimeout(resolve, 5));
      const hook = state.afterRead;
      state.afterRead = undefined;
      hook?.();
      return found;
    },
  };
  /** The advisory lock, modelled as one promise chain per key. */
  const locks = new Map<string, Promise<void>>();
  const db = {
    __rows: rows,
    __state: state,
    systemEvent,
    $transaction: async (fn: (tx: unknown) => Promise<unknown>) => {
      let release = () => {};
      const tx = {
        systemEvent,
        $executeRaw: async (_sql: unknown, key: string) => {
          const prior = locks.get(key) ?? Promise.resolve();
          const held = new Promise<void>((resolve) => {
            release = resolve;
          });
          locks.set(
            key,
            prior.then(() => held),
          );
          await prior;
          return 1;
        },
      };
      state.open += 1;
      const before = rows.map((row) => ({ ...row }));
      try {
        return await fn(tx);
      } catch (error) {
        rows.splice(0, rows.length, ...before);
        throw error;
      } finally {
        state.open -= 1;
        release();
      }
    },
  };
  return { __esModule: true, default: db };
});

/** Transactions open at each telemetry line the event recorder emits. */
const mockOpenAtTelemetry: number[] = vi.hoisted(() => []);
vi.mock("../../lib/observability/betterstack-telemetry", async () => ({
  ...(await vi.importActual<
    typeof import("../../lib/observability/betterstack-telemetry")
  >("../../lib/observability/betterstack-telemetry")),
  emitTelemetryLog: vi.fn(async () => {
    const { default: client } = await import("../../lib/prisma");
    mockOpenAtTelemetry.push(
      (client as unknown as { __state: { open: number } }).__state.open,
    );
    return "skipped";
  }),
}));

import * as Sentry from "@sentry/nextjs";
import { reportSentryError } from "../../lib/observability/report";
import {
  reportNewRowFailures,
  ROW_FAILURE_CLAIM_LEASE_MS,
} from "../../lib/observability/row-failures";
import { failureKind } from "../../lib/observability/batch-kinds";
import {
  applyErrorBudget,
  initSentry,
  resetSentryBudgetState,
} from "../../sentry.shared.config";
import {
  SYNTHETIC_DSN,
  scriptedStatusTransport,
  type ScriptedDelivery,
} from "../fixtures/sentry-fake-transport";

const db = await vi.hoisted(async () => {
  const { default: prisma } = await import("../../lib/prisma");
  return prisma as unknown as {
    __rows: Array<Record<string, unknown>>;
    __state: { open: number; afterRead?: () => void };
    systemEvent: { updateMany: Mock };
  };
});
const script: Array<number | Promise<number>> = [];
const seen: ScriptedDelivery[] = [];
/** Transactions open at each transport request. */
const openAtSend: number[] = [];
/** Row-failure page ids, in the order the transport was handed them. */
const handedIds: string[] = [];
/** Answers the tests hold back, settled with 503 after each test if still open. */
const heldAnswers: Array<(status: number) => void> = [];

/** A transport answer the test gives later. */
function heldAnswer(): (status: number) => void {
  let settle: (status: number) => void = () => {};
  script.push(
    new Promise<number>((resolve) => {
      settle = resolve;
    }),
  );
  heldAnswers.push(settle);
  return settle;
}

beforeAll(() => {
  process.env.NEXT_PUBLIC_SENTRY_DSN = SYNTHETIC_DSN;
  process.env.NEXT_PUBLIC_SENTRY_ENVIRONMENT = "production";
  initSentry({
    defaultIntegrations: false,
    sendClientReports: false,
    tracesSampleRate: 0,
    transport: scriptedStatusTransport(script, seen, (events) => {
      openAtSend.push(db.__state.open);
      for (const event of events) {
        if (/failing in a new way/.test(event.message ?? "")) {
          handedIds.push(event.event_id ?? "");
        }
      }
    }),
  });
});

afterAll(async () => {
  await Sentry.close(0);
  delete process.env.NEXT_PUBLIC_SENTRY_DSN;
  delete process.env.NEXT_PUBLIC_SENTRY_ENVIRONMENT;
});

beforeEach(() => {
  db.__rows.length = 0;
  script.length = 0;
  seen.length = 0;
  openAtSend.length = 0;
  handedIds.length = 0;
  mockOpenAtTelemetry.length = 0;
  resetSentryBudgetState();
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
});

afterEach(() => {
  vi.useRealTimers();
  for (const settle of heldAnswers.splice(0)) settle(503);
});

/** Waits for the fake database to reach `done`, or fails after a second. */
async function until(done: () => boolean): Promise<void> {
  for (let i = 0; i < 100 && !done(); i++) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  expect(done()).toBe(true);
}

/** Row-failure pages Sentry accepted. */
const accepted = () =>
  seen.filter(
    (s) =>
      s.status === 200 && /failing in a new way/.test(s.event.message ?? ""),
  ).length;

const gatewayFailure = (id: string, status: number) => ({
  id,
  error: new Error(`Razorpay GET failed: ${status}`),
});

const report = (failures: Array<{ id: string; error: unknown }>) =>
  reportNewRowFailures({
    job: "retry-auto-refunds",
    subsystem: "payments",
    failures,
  });

/** Ten other faults this hour open the per-process breaker. */
function openBreaker() {
  for (let i = 0; i < 10; i++) {
    applyErrorBudget({ message: `unrelated fault ${"x".repeat(i + 1)}` });
  }
}

it("reports a failure whose error object a door already captured", async () => {
  const error = new Error("Refund failed at the gateway");
  reportSentryError(error, { subsystem: "payments", op: "refund" });

  await reportNewRowFailures({
    job: "reconcile-payment-status",
    subsystem: "payments",
    failures: [{ id: "pay-1", error }],
  });

  expect(accepted()).toBe(1);
});

it("treats a change of gateway status on the same row as a new failure", async () => {
  expect(await report([gatewayFailure("pay-1", 503)])).toMatchObject({
    newFailures: 1,
    repeatFailures: 0,
  });
  expect(await report([gatewayFailure("pay-1", 503)])).toMatchObject({
    newFailures: 0,
    repeatFailures: 1,
  });
  expect(await report([gatewayFailure("pay-1", 401)])).toMatchObject({
    newFailures: 1,
    repeatFailures: 0,
  });
  expect(accepted()).toBe(2);
});

it("delivers a 401 after a 503 through the real budget filter", async () => {
  await report([gatewayFailure("pay-1", 503)]);
  await report([gatewayFailure("pay-2", 401)]);

  expect(accepted()).toBe(2);
});

it("reads the status of a structured gateway error, not only its text", async () => {
  const structured = (statusCode: number) => ({
    id: "pay-1",
    error: Object.assign(new Error("Refund failed"), {
      originalError: { statusCode, error: { code: "SERVER_ERROR" } },
    }),
  });

  await report([structured(503)]);
  await report([structured(401)]);

  expect(accepted()).toBe(2);
});

it("keeps a failure Sentry refused pending until a later run delivers it", async () => {
  script.push(503);

  // Each tick in a fresh process: the refused run charged this process's hourly throttle.
  const runs = [];
  for (let tick = 0; tick < 3; tick++) {
    resetSentryBudgetState();
    runs.push(await report([gatewayFailure("pay-1", 503)]));
  }

  expect(runs.map((r) => r.heldFailures)).toEqual([1, 0, 0]);
  expect(runs.map((r) => r.newFailures)).toEqual([0, 1, 0]);
  expect(runs.map((r) => r.repeatFailures)).toEqual([0, 0, 1]);
  expect(accepted()).toBe(1);
});

it("pages a failure the budget held on a later run, even when it does not recur", async () => {
  openBreaker();
  expect(await report([gatewayFailure("pay-1", 503)])).toMatchObject({
    heldFailures: 1,
  });
  expect(accepted()).toBe(0);

  // An hour on, the breaker has closed; the trial hold's marker is gone, so the row does not fail again.
  resetSentryBudgetState();
  expect(await report([])).toMatchObject({ newFailures: 1 });

  expect(accepted()).toBe(1);
  expect(await report([])).toMatchObject({ newFailures: 0 });
  expect(accepted()).toBe(1);
});

it("pages a report its sender abandoned mid-send once the claim's lease runs out", async () => {
  vi.useFakeTimers({
    now: new Date("2026-12-08T10:00:00Z"),
    toNotFake: [
      "setTimeout",
      "clearTimeout",
      "setInterval",
      "clearInterval",
      "setImmediate",
      "clearImmediate",
      "nextTick",
      "queueMicrotask",
      "hrtime",
      "performance",
    ],
  });
  script.push(503);
  // The sender loses the database after Sentry refused it, so its claim is never released.
  db.systemEvent.updateMany.mockRejectedValueOnce(new Error("connection lost"));
  await report([gatewayFailure("pay-1", 503)]);

  // Still within the lease: the claim is in flight, so a second reporter does not page it.
  expect(await report([])).toMatchObject({ newFailures: 0 });
  expect(accepted()).toBe(0);

  vi.setSystemTime(Date.now() + ROW_FAILURE_CLAIM_LEASE_MS + 1_000);
  resetSentryBudgetState();
  expect(await report([])).toMatchObject({ newFailures: 1 });
  expect(accepted()).toBe(1);
});

it("keeps an undelivered report eligible past the 30-day memory of a sent one", async () => {
  vi.useFakeTimers({
    now: new Date("2026-12-08T10:00:00Z"),
    toNotFake: [
      "setTimeout",
      "clearTimeout",
      "setInterval",
      "clearInterval",
      "setImmediate",
      "clearImmediate",
      "nextTick",
      "queueMicrotask",
      "hrtime",
      "performance",
    ],
  });
  script.push(503);
  await report([gatewayFailure("pay-1", 503)]);

  // The ticker never ran the job for 31 days; the trial hold is still unstamped.
  vi.setSystemTime(Date.now() + 31 * 24 * 60 * 60 * 1000);
  expect(await report([])).toMatchObject({ newFailures: 1 });
  expect(accepted()).toBe(1);
});

it("pages nothing when another sender settles the lapsed claim before this run reclaims it", async () => {
  script.push(503);
  await report([gatewayFailure("pay-1", 503)]);
  const [pending] = db.__rows;
  // The first sender's late delivery is confirmed between this run's read and its reclaim.
  db.__state.afterRead = () => {
    Object.assign(pending, {
      category: "STANDING_FINDING",
      createdAt: new Date(),
    });
  };

  expect(await report([])).toMatchObject({ newFailures: 0, heldFailures: 0 });
  expect(seen).toHaveLength(1);
});

it("emits the findings' telemetry only after the claim commits", async () => {
  await report([gatewayFailure("pay-1", 503)]);

  expect(mockOpenAtTelemetry.length).toBeGreaterThan(0);
  expect(mockOpenAtTelemetry.every((open) => open === 0)).toBe(true);
});

it("settles a page whose 2xx lands after the wait, so the next run pages nothing", async () => {
  const answer = heldAnswer();
  expect(await report([gatewayFailure("pay-1", 503)])).toMatchObject({
    newFailures: 0,
    heldFailures: 1,
  });

  answer(200);
  await until(() => db.__rows.every((r) => r.category === "STANDING_FINDING"));
  resetSentryBudgetState();
  expect(await report([gatewayFailure("pay-1", 503)])).toMatchObject({
    repeatFailures: 1,
  });
  expect(handedIds).toHaveLength(1);
}, 15_000);

it("retries an unanswered page under the same event id once its lease runs out", async () => {
  vi.useFakeTimers({
    now: new Date("2026-12-08T10:00:00Z"),
    toNotFake: [
      "setTimeout",
      "clearTimeout",
      "setInterval",
      "clearInterval",
      "setImmediate",
      "clearImmediate",
      "nextTick",
      "queueMicrotask",
      "hrtime",
      "performance",
    ],
  });
  heldAnswer();
  await report([gatewayFailure("pay-1", 503)]);

  // The first upload never answers; past the lease, another run sends it again.
  vi.setSystemTime(Date.now() + ROW_FAILURE_CLAIM_LEASE_MS + 1_000);
  resetSentryBudgetState();
  expect(await report([])).toMatchObject({ newFailures: 1 });
  expect(handedIds).toHaveLength(2);
  expect(handedIds[1]).toBe(handedIds[0]);
  expect(handedIds[0]).toMatch(/^[0-9a-f]{32}$/);
}, 15_000);

it("pages once when two overlapping reporters meet the same failure", async () => {
  await Promise.all([
    report([gatewayFailure("pay-1", 503)]),
    report([gatewayFailure("pay-1", 503)]),
  ]);

  expect(accepted()).toBe(1);
  expect(db.__rows).toHaveLength(1);
});

it("waits for Sentry with no claim transaction open", async () => {
  await report([gatewayFailure("pay-1", 503)]);

  expect(openAtSend).toEqual([0]);
});

it("keeps an explicit HTTP status in a failure kind, never a duration", () => {
  expect(failureKind("timeout after 401ms")).toBe(
    failureKind("timeout after 402ms"),
  );
  expect(failureKind("503 Gateway unavailable")).not.toBe(
    failureKind("401 Gateway unavailable"),
  );
  expect(failureKind("Refund failed (statusCode: 503)")).not.toBe(
    failureKind("Refund failed (statusCode: 401)"),
  );
  expect(failureKind("Razorpay GET failed: 503")).not.toBe(
    failureKind("Razorpay GET failed: 401"),
  );
  expect(failureKind('{"statusCode":503}')).not.toBe(
    failureKind('{"statusCode":401}'),
  );
});
