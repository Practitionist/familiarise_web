/**
 * The row-failure claim on real Postgres, through the real Sentry client over a
 * fake HTTP layer: overlapping reporters page once, a page Sentry refused stays
 * pending until a later run delivers it, and a 503 and a 401 in the gateway's
 * text are two kinds. Disposable CI database only.
 */
import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import * as Sentry from "@sentry/nextjs";
import prisma from "../../lib/prisma";
import {
  hasDueRowFailureReport,
  reportNewRowFailures,
} from "../../lib/observability/row-failures";
import { initSentry, resetSentryBudgetState } from "../../sentry.shared.config";
import {
  SYNTHETIC_DSN,
  scriptedStatusTransport,
  type ScriptedDelivery,
} from "../fixtures/sentry-fake-transport";

const script: number[] = [];
const seen: ScriptedDelivery[] = [];

beforeAll(() => {
  process.env.NEXT_PUBLIC_SENTRY_DSN = SYNTHETIC_DSN;
  process.env.NEXT_PUBLIC_SENTRY_ENVIRONMENT = "production";
  initSentry({
    defaultIntegrations: false,
    sendClientReports: false,
    tracesSampleRate: 0,
    transport: scriptedStatusTransport(script, seen),
  });
});

afterAll(async () => {
  await Sentry.close(0);
  delete process.env.NEXT_PUBLIC_SENTRY_DSN;
  delete process.env.NEXT_PUBLIC_SENTRY_ENVIRONMENT;
});

beforeEach(() => {
  script.length = 0;
  seen.length = 0;
  resetSentryBudgetState();
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
});

const accepted = () => seen.filter((s) => s.status === 200).length;

function reporter(job: string) {
  return (failures: Array<{ id: string; error: unknown }>) =>
    reportNewRowFailures({ job, subsystem: "payments", failures });
}

const findingCount = (job: string, category: string) =>
  prisma.systemEvent.count({
    where: {
      category,
      correlationId: { startsWith: `standing:${job}:row-failure:` },
    },
  });

it("pages once and records one sent finding when three reporters meet the same failure", async () => {
  const job = `db-tier-${randomUUID()}`;
  const report = reporter(job);
  const failure = {
    id: `pay-${randomUUID()}`,
    error: new Error("Razorpay GET failed: 503"),
  };

  const counts = await Promise.all([
    report([failure]),
    report([failure]),
    report([failure]),
  ]);

  expect(counts.map((c) => c.newFailures).sort()).toEqual([0, 0, 1]);
  expect(accepted()).toBe(1);
  expect(await findingCount(job, "STANDING_FINDING")).toBe(1);
  expect(await findingCount(job, "STANDING_FINDING_PENDING")).toBe(0);
});

it("keeps a page Sentry answered 503 pending, and the next run delivers it", async () => {
  const job = `db-tier-${randomUUID()}`;
  const report = reporter(job);
  const failure = {
    id: `pay-${randomUUID()}`,
    error: new Error("Razorpay GET failed: 503"),
  };
  script.push(503);

  expect(await report([failure])).toMatchObject({ heldFailures: 1 });
  expect(await findingCount(job, "STANDING_FINDING_PENDING")).toBe(1);
  // The released claim is due at once, so the ticker's probe runs the job again.
  expect(await hasDueRowFailureReport(prisma, job, new Date())).toBe(true);

  // A fresh process: the refused run charged its own hourly throttle.
  resetSentryBudgetState();
  expect(await report([failure])).toMatchObject({ newFailures: 1 });
  expect(await report([failure])).toMatchObject({ repeatFailures: 1 });
  expect(accepted()).toBe(1);
  expect(await findingCount(job, "STANDING_FINDING")).toBe(1);
  expect(await hasDueRowFailureReport(prisma, job, new Date())).toBe(false);
});

it("pages a 503 and then a 401 in the gateway's text as two failures of one row", async () => {
  const job = `db-tier-${randomUUID()}`;
  const report = reporter(job);
  const id = `pay-${randomUUID()}`;

  await report([{ id, error: new Error("Razorpay GET failed: 503") }]);
  await report([{ id, error: new Error("Razorpay GET failed: 401") }]);

  expect(accepted()).toBe(2);
});
