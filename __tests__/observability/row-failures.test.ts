/**
 * @jest-environment node
 */

/**
 * The once-per-failure report a refund sweep sends. It is a fresh event, so an
 * error some door already captured still reaches Sentry; a change of gateway
 * status is a new failure kind, through the real budget filter too; a failure
 * the budget holds stays eligible; and two overlapping reporters page once.
 */

jest.mock("@sentry/core", () => ({
  ...jest.requireActual("@sentry/core"),
  captureException: jest.fn(() => "event-1"),
  captureMessage: jest.fn(() => "event-2"),
}));

type Finding = { correlationId: string; createdAt: Date };
const findings: Finding[] = [];
/** The transaction's advisory lock, modelled as one promise chain per key. */
const locks = new Map<string, Promise<void>>();

/** Reads wait a moment for an overlapping reader, so both read before either writes. */
async function overlappingRead(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 5));
}

jest.mock("../../lib/prisma", () => {
  const systemEvent = {
    findMany: jest.fn(
      async (args: { where: { correlationId?: { in: string[] } } }) => {
        const wanted = args.where.correlationId?.in;
        const snapshot = findings.filter(
          (f) => !wanted || wanted.includes(f.correlationId),
        );
        await overlappingRead();
        return snapshot;
      },
    ),
    deleteMany: jest.fn(
      async (args: { where: { correlationId: { in: string[] } } }) => {
        const before = findings.length;
        for (let i = findings.length - 1; i >= 0; i--) {
          if (args.where.correlationId.in.includes(findings[i].correlationId))
            findings.splice(i, 1);
        }
        return { count: before - findings.length };
      },
    ),
  };
  const db = {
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
      const before = findings.length;
      try {
        return await fn(tx);
      } catch (error) {
        findings.splice(before);
        throw error;
      } finally {
        release();
      }
    },
  };
  return { __esModule: true, default: db };
});
jest.mock("../../lib/enterprise/system-events", () => ({
  recordSystemEvent: jest.fn(async (event: { correlationId: string }) => {
    findings.push({
      correlationId: event.correlationId,
      createdAt: new Date(),
    });
  }),
  recordSystemEventsTx: jest.fn(
    async (_tx: unknown, events: Array<{ correlationId: string }>) => {
      for (const event of events) {
        findings.push({
          correlationId: event.correlationId,
          createdAt: new Date(),
        });
      }
    },
  ),
}));

import * as Sentry from "@sentry/core";
import type { Event } from "@sentry/core";
import { reportSentryError } from "../../lib/observability/report";
import { reportNewRowFailures } from "../../lib/observability/row-failures";
import { failureKind } from "../../lib/observability/batch-kinds";
import {
  applyErrorBudget,
  resetSentryBudgetState,
} from "../../sentry.shared.config";

const sent = () =>
  (Sentry.captureException as jest.Mock).mock.calls.length +
  (Sentry.captureMessage as jest.Mock).mock.calls.length;

/** The batch messages that survived the real `beforeSend` budget stage, each judged once, when sent. */
let judged = 0;
let survived = 0;
function delivered(): number {
  const calls = (Sentry.captureMessage as jest.Mock).mock.calls as Array<
    [string, Event]
  >;
  for (; judged < calls.length; judged++) {
    const [message, context] = calls[judged];
    const event = applyErrorBudget({
      message,
      level: context.level,
      tags: context.tags,
      extra: context.extra,
      fingerprint: context.fingerprint,
    });
    if (event !== null) survived++;
  }
  return survived;
}

const gatewayFailure = (id: string, status: number) => ({
  id,
  error: new Error(`${status} Razorpay GET failed`),
});

const report = (failures: Array<{ id: string; error: unknown }>) =>
  reportNewRowFailures({
    job: "retry-auto-refunds",
    subsystem: "payments",
    failures,
  });

beforeEach(() => {
  jest.clearAllMocks();
  findings.length = 0;
  locks.clear();
  resetSentryBudgetState();
  judged = 0;
  survived = 0;
  jest.spyOn(console, "error").mockImplementation(() => {});
  jest.spyOn(console, "warn").mockImplementation(() => {});
});

it("reports a failure whose error object a door already captured", async () => {
  const error = new Error("Refund failed at the gateway");
  reportSentryError(error, { subsystem: "payments", op: "refund" });
  const before = sent();

  await reportNewRowFailures({
    job: "reconcile-payment-status",
    subsystem: "payments",
    failures: [{ id: "pay-1", error }],
  });

  expect(sent()).toBe(before + 1);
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
});

it("delivers a 401 after a 503 through the real budget filter", async () => {
  await report([gatewayFailure("pay-1", 503)]);
  await report([gatewayFailure("pay-2", 401)]);

  expect(delivered()).toBe(2);
});

it("keeps a failure the budget held eligible for a later run", async () => {
  // Ten other faults this hour open the per-process breaker.
  for (let i = 0; i < 10; i++) {
    applyErrorBudget({ message: `unrelated fault ${"x".repeat(i + 1)}` });
  }
  await report([gatewayFailure("pay-1", 503)]);
  expect(delivered()).toBe(0);

  // An hour on, the breaker has closed.
  resetSentryBudgetState();
  await report([gatewayFailure("pay-1", 503)]);

  expect(delivered()).toBe(1);
});

it("pages once when two overlapping reporters meet the same failure", async () => {
  await Promise.all([
    report([gatewayFailure("pay-1", 503)]),
    report([gatewayFailure("pay-1", 503)]),
  ]);

  expect((Sentry.captureMessage as jest.Mock).mock.calls).toHaveLength(1);
  expect(findings).toHaveLength(1);
});

it("keeps only an explicit HTTP status in a failure kind, never a duration", () => {
  expect(failureKind("timeout after 401ms")).toBe(
    failureKind("timeout after 402ms"),
  );
  expect(failureKind("503 Gateway unavailable")).not.toBe(
    failureKind("401 Gateway unavailable"),
  );
  expect(failureKind("Refund failed (statusCode: 503)")).not.toBe(
    failureKind("Refund failed (statusCode: 401)"),
  );
});

it("leaves no suppression marker when the run stops before its report is sent", async () => {
  (Sentry.captureMessage as jest.Mock).mockImplementationOnce(() => {
    throw new Error("instance froze");
  });
  await report([gatewayFailure("pay-1", 503)]).catch(() => undefined);
  (Sentry.captureMessage as jest.Mock).mockClear();

  expect(findings).toHaveLength(0);
  // The stopped run charged the hour's throttle; an hour on, the next run pages it.
  resetSentryBudgetState();
  expect(await report([gatewayFailure("pay-1", 503)])).toMatchObject({
    newFailures: 1,
    repeatFailures: 0,
  });
});
