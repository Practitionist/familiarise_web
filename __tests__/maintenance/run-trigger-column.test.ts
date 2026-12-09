/** @jest-environment node */

// Who started a run and where it ran are columns; no `admin:<id>` string is written or parsed.

const mockDb = {
  systemJobExecution: {
    updateMany: jest.fn(async () => ({ count: 1 })),
    create: jest.fn(async () => ({ id: "row-new" })),
    findMany: jest.fn(),
    count: jest.fn(async () => 2),
  },
  user: { findMany: jest.fn() },
};

jest.mock("@/lib/prisma", () => ({
  __esModule: true,
  get default() {
    return mockDb;
  },
}));
jest.mock("@/lib/auth-helpers", () => ({
  requireBackofficeSurface: jest.fn().mockResolvedValue({ session: {} }),
}));

import { NextRequest } from "next/server";
import { JobTrigger } from "@prisma/client";
import { configSkipWhere } from "@/lib/cron/completion-evidence";
import { recordRouteRun } from "@/lib/cron/run-record";
import {
  adminActorId,
  currentRun,
  withRunContext,
} from "@/lib/cron/run-context";
import { GET } from "@/app/api/staff/system-jobs/executions/route";

const ENV = process.env.NEXT_PUBLIC_SENTRY_ENVIRONMENT;
beforeEach(() => {
  jest.clearAllMocks();
  process.env.NEXT_PUBLIC_SENTRY_ENVIRONMENT = "production";
});
afterAll(() => {
  process.env.NEXT_PUBLIC_SENTRY_ENVIRONMENT = ENV;
});

it("the trigger vocabulary is the three writers code has", () => {
  expect(Object.values(JobTrigger).sort()).toEqual([
    "ADMIN",
    "CRON",
    "GITHUB_ACTIONS",
  ]);
});

it("an admin run names its admin in its own column", async () => {
  await withRunContext({ trigger: "ADMIN", triggeredByUserId: "u-1" }, () =>
    Promise.resolve(expect(adminActorId()).toBe("u-1")),
  );
  await withRunContext({ trigger: "CRON" }, () =>
    Promise.resolve(expect(adminActorId()).toBeUndefined()),
  );
});

it("a stand-down row carries trigger, actor and environment as columns", async () => {
  await withRunContext({ trigger: "ADMIN", triggeredByUserId: "u-1" }, () =>
    recordRouteRun(currentRun()!, {
      jobName: "job-a",
      outcome: "HELD",
      httpStatus: 409,
    }),
  );
  const [args] = mockDb.systemJobExecution.create.mock.calls[0] as unknown as [
    { data: Record<string, unknown> & { result: object } },
  ];
  expect(args.data).toMatchObject({
    trigger: "ADMIN",
    triggeredByUserId: "u-1",
    environment: "production",
  });
  expect(args.data).not.toHaveProperty("triggeredBy");
  expect(args.data.result).not.toHaveProperty("environment");
});

it("readers filter the environment column", () => {
  expect(configSkipWhere("production")).toMatchObject({
    environment: "production",
  });
  expect(JSON.stringify(configSkipWhere("production"))).not.toContain(
    '"environment"]',
  );
});

it("the staff list names an admin from triggeredByUserId and the ticker by its trigger", async () => {
  mockDb.systemJobExecution.findMany.mockResolvedValue([
    { id: "r1", trigger: "ADMIN", triggeredByUserId: "u-1", result: null },
    { id: "r2", trigger: "CRON", triggeredByUserId: null, result: null },
  ]);
  mockDb.user.findMany.mockResolvedValue([
    { id: "u-1", name: "Asha", email: "asha@example.test" },
  ]);
  const res = await GET(
    new NextRequest(
      "http://localhost/api/staff/system-jobs/executions?environment=production",
    ),
  );
  const body = (await res.json()) as {
    executions: { triggeredBy: { name: string } }[];
  };
  expect(mockDb.user.findMany).toHaveBeenCalledWith(
    expect.objectContaining({ where: { id: { in: ["u-1"] } } }),
  );
  expect(body.executions.map((e) => e.triggeredBy.name)).toEqual([
    "Asha",
    "System (Cron)",
  ]);
  expect(mockDb.systemJobExecution.findMany).toHaveBeenCalledWith(
    expect.objectContaining({
      where: expect.objectContaining({ environment: "production" }),
    }),
  );
});
