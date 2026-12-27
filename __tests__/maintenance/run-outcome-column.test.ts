/** @vitest-environment node */

// A finished run's verdict is the RunOutcome column; `result` keeps only the free payload.

import { beforeEach, expect, it, vi } from "vitest";
const mockDb = vi.hoisted(() => ({
  systemJobExecution: {
    updateMany: vi.fn(async function () {
      return { count: 1 };
    }),
    create: vi.fn(async function () {
      return { id: "row-new" };
    }),
  },
}));

vi.mock("@/lib/prisma", () => ({
  __esModule: true,
  get default() {
    return mockDb;
  },
}));

import { RunOutcome } from "@prisma/client";
import { configSkipWhere } from "@/lib/cron/completion-evidence";
import { recordRouteRun } from "@/lib/cron/run-record";
import { routeOutcome, runOutcomeSchema } from "@/lib/cron/run-outcome";
import {
  withRunContext,
  noteRunFinished,
  currentRun,
} from "@/lib/cron/run-context";

beforeEach(() => vi.clearAllMocks());

it("the code's outcome vocabulary is the database enum", () => {
  expect(Object.values(runOutcomeSchema.enum).sort()).toEqual(
    Object.values(RunOutcome).sort(),
  );
  expect(routeOutcome({}, 207)).toEqual({ outcome: "PARTIAL" });
  expect(routeOutcome({}, 200)).toEqual({ outcome: "COMPLETED" });
});

it("a route's verdict lands in the outcome column, not in result", async () => {
  await withRunContext({ trigger: "CRON" }, async () => {
    noteRunFinished("row-1", null);
    await recordRouteRun(currentRun()!, {
      jobName: "job-a",
      outcome: "PARTIAL",
      httpStatus: 207,
    });
  });
  const [args] = mockDb.systemJobExecution.updateMany.mock
    .calls[0] as unknown as [
    { data: { outcome: string; status: string; result: object } },
  ];
  expect(args.data).toMatchObject({ outcome: "PARTIAL", status: "FAILED" });
  expect(args.data.result).not.toHaveProperty("outcome");
});

it("a stand-down that opened no row is written with its outcome", async () => {
  await withRunContext({ trigger: "CRON" }, async () => {
    await recordRouteRun(currentRun()!, {
      jobName: "job-b",
      outcome: "HELD",
      httpStatus: 409,
    });
  });
  const [args] = mockDb.systemJobExecution.create.mock.calls[0] as unknown as [
    { data: { outcome: string; status: string; result: object } },
  ];
  expect(args.data).toMatchObject({ outcome: "HELD", status: "CANCELLED" });
  expect(args.data.result).not.toHaveProperty("outcome");
});

it("a config skip is read from the column", () => {
  expect(configSkipWhere("production")).toMatchObject({
    status: "CANCELLED",
    outcome: "SKIPPED",
  });
  expect(JSON.stringify(configSkipWhere("production"))).not.toContain(
    '"outcome"]',
  );
});
