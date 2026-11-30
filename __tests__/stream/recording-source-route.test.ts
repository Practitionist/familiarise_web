/**
 * @jest-environment node
 */

/**
 * Setting a batch's or run's pinned recording source: the plan owner only, a
 * source of the same plan that has held a session, never the batch itself,
 * written under the plan row lock with the rules in the update's own `where`.
 */

jest.mock("server-only", () => ({}));
jest.mock("@sentry/nextjs", () => ({
  __esModule: true,
  captureException: jest.fn(),
}));
jest.mock("../../lib/auth-server", () => ({
  __esModule: true,
  getSession: jest.fn(),
}));
jest.mock("../../lib/auth-helpers", () => ({
  __esModule: true,
  requireApiAuth: async () => ({ session: await getSession() }),
  isPrivileged: (role: string | null | undefined) =>
    role === "ADMIN" || role === "STAFF",
}));

const mockTx = {
  $executeRaw: jest.fn(async () => 1),
  class: { findFirst: jest.fn(), updateMany: jest.fn(), count: jest.fn() },
  webinar: { findFirst: jest.fn(), updateMany: jest.fn(), count: jest.fn() },
};
jest.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: {
    $transaction: jest.fn(async (run: (tx: typeof mockTx) => unknown) =>
      run(mockTx),
    ),
    class: { findFirst: jest.fn(), findMany: jest.fn() },
    webinar: { findFirst: jest.fn(), findMany: jest.fn() },
  },
}));

import { readFileSync } from "fs";
import { join } from "path";

import prisma from "../../lib/prisma";
import { getSession } from "../../lib/auth-server";
import {
  GET as getClassSource,
  PATCH as patchClass,
} from "../../app/api/bookings/classes/[classId]/recording-source/route";
import {
  GET as getWebinarSource,
  PATCH as patchWebinar,
} from "../../app/api/bookings/webinars/[webinarId]/recording-source/route";
import {
  recordingSourceBody,
  recordingSourceBodySchema,
  RECORDING_SOURCE_NONE,
} from "@/lib/stream/recording-sharing-contract";

const OWNER = { id: "u-host", role: "USER", consultantProfileId: "host" };

function jsonRequest(body: unknown) {
  return new Request("http://localhost/x", {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

const patch = (body: unknown, classId = "inst-B") =>
  patchClass(jsonRequest(body), { params: Promise.resolve({ classId }) });

const patchRun = (body: unknown, webinarId: string) =>
  patchWebinar(jsonRequest(body), { params: Promise.resolve({ webinarId }) });

async function answer(res: Response) {
  return { status: res.status, body: await res.json() };
}

beforeEach(() => {
  (getSession as jest.Mock).mockResolvedValue({ user: OWNER });
  mockTx.class.findFirst.mockResolvedValue({ classPlanId: "plan-1" });
  mockTx.class.updateMany.mockResolvedValue({ count: 1 });
  mockTx.class.count.mockResolvedValue(0);
  mockTx.webinar.findFirst.mockResolvedValue({ webinarPlanId: "wplan-1" });
  mockTx.webinar.updateMany.mockResolvedValue({ count: 1 });
});

describe("PATCH recording-source", () => {
  it("pins a started batch of the same plan under the plan row lock", async () => {
    const res = await answer(await patch({ sourceId: "inst-A" }));
    expect(res).toEqual({ status: 200, body: { sourceId: "inst-A" } });

    const [lock] = mockTx.$executeRaw.mock.calls[0] as unknown as [
      TemplateStringsArray,
    ];
    expect(lock.join("?")).toContain('"ClassPlan" WHERE id = ? FOR UPDATE');
    expect(mockTx.$executeRaw.mock.invocationCallOrder[0]).toBeLessThan(
      mockTx.class.updateMany.mock.invocationCallOrder[0]!,
    );
    const { where, data } = mockTx.class.updateMany.mock.calls[0]![0];
    expect(data).toEqual({ sharedRecordingsFromId: "inst-A" });
    expect(where).toMatchObject({
      id: "inst-B",
      classPlanId: "plan-1",
      classPlan: {
        consultantProfileId: "host",
        classes: {
          some: {
            id: "inst-A",
            deletedAt: null,
            appointment: {
              occurrences: {
                some: {
                  startsAt: { lte: expect.any(Date) },
                  completionStatus: { notIn: ["CANCELLED", "RESCHEDULED"] },
                },
              },
            },
          },
        },
      },
    });
  });

  it("refuses another plan's batch", async () => {
    mockTx.class.updateMany.mockResolvedValue({ count: 0 });
    mockTx.class.count.mockResolvedValue(0);
    const res = await answer(await patch({ sourceId: "other" }));
    expect(res).toMatchObject({
      status: 409,
      body: { code: "SHARE_SOURCE_OTHER_PLAN" },
    });
    expect(mockTx.class.count).toHaveBeenCalledWith({
      where: { id: "other", classPlanId: "plan-1", deletedAt: null },
    });
  });

  it("refuses a batch of the plan that has not held a session", async () => {
    mockTx.class.updateMany.mockResolvedValue({ count: 0 });
    mockTx.class.count.mockResolvedValue(1);
    const res = await answer(await patch({ sourceId: "later" }));
    expect(res).toMatchObject({
      status: 409,
      body: { code: "SHARE_SOURCE_NOT_STARTED" },
    });
  });

  it("refuses the batch itself, with a database CHECK behind it", async () => {
    const res = await answer(await patch({ sourceId: "inst-B" }));
    expect(res).toMatchObject({
      status: 409,
      body: { code: "SHARE_SOURCE_SELF" },
    });
    expect(prisma.$transaction).not.toHaveBeenCalled();
    const sql = readFileSync(
      join(process.cwd(), "prisma/sql/check-constraints.sql"),
      "utf8",
    );
    for (const name of [
      "class_shared_recordings_not_self",
      "webinar_shared_recordings_not_self",
    ]) {
      expect(sql).toMatch(
        new RegExp(
          `${name}"?\\s+CHECK \\("sharedRecordingsFromId" IS NULL OR "sharedRecordingsFromId" <> "id"\\)`,
        ),
      );
    }
  });

  it("answers not found to a caller who does not own the plan", async () => {
    (getSession as jest.Mock).mockResolvedValue({
      user: { id: "u-other", role: "USER", consultantProfileId: "someone" },
    });
    mockTx.class.findFirst.mockResolvedValue(null);
    const res = await answer(await patch({ sourceId: "inst-A" }));
    expect(res).toMatchObject({ status: 404, body: { code: "NOT_FOUND" } });
    expect(mockTx.class.findFirst).toHaveBeenCalledWith({
      where: {
        id: "inst-B",
        deletedAt: null,
        classPlan: { consultantProfileId: "someone" },
      },
      select: { classPlanId: true },
    });
    expect(mockTx.class.updateMany).not.toHaveBeenCalled();
  });

  it("lets staff manage any plan, as the batch update route does", async () => {
    (getSession as jest.Mock).mockResolvedValue({
      user: { id: "u-staff", role: "STAFF", consultantProfileId: null },
    });
    await patch({ sourceId: "inst-A" });
    const { where } = mockTx.class.updateMany.mock.calls[0]![0];
    expect(where.classPlan).not.toHaveProperty("consultantProfileId");
  });

  it("clears the pin without checking a source", async () => {
    const res = await answer(await patch({ sourceId: null }));
    expect(res).toEqual({ status: 200, body: { sourceId: null } });
    const { where, data } = mockTx.class.updateMany.mock.calls[0]![0];
    expect(data).toEqual({ sharedRecordingsFromId: null });
    expect(where.classPlan).toEqual({ consultantProfileId: "host" });
  });

  it("refuses a body the schema does not take", async () => {
    for (const body of [{}, { sourceId: 5 }, { sourceId: "a", extra: true }]) {
      const res = await answer(await patch(body));
      expect(res).toMatchObject({
        status: 400,
        body: { code: "INVALID_INPUT" },
      });
    }
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it("locks the webinar plan and checks the plan's runs for a webinar", async () => {
    const res = await answer(await patchRun({ sourceId: "run-A" }, "run-B"));
    expect(res).toEqual({ status: 200, body: { sourceId: "run-A" } });
    const [lock] = mockTx.$executeRaw.mock.calls[0] as unknown as [
      TemplateStringsArray,
    ];
    expect(lock.join("?")).toContain('"WebinarPlan" WHERE id = ? FOR UPDATE');
    const { where } = mockTx.webinar.updateMany.mock.calls[0]![0];
    expect(where).toMatchObject({
      id: "run-B",
      webinarPlanId: "wplan-1",
      webinarPlan: { webinars: { some: { id: "run-A" } } },
    });
  });
});

describe("GET recording-source", () => {
  it("lists the plan's other started batches by start date with their recorded sessions", async () => {
    (prisma.class.findFirst as jest.Mock).mockResolvedValue({
      classPlanId: "plan-1",
      sharedRecordingsFromId: "inst-A",
    });
    const recorded = (ordinal: number, has: boolean) => ({
      ordinal,
      startsAt: new Date("2026-10-03T04:30:00Z"),
      meeting: { recordings: has ? [{ id: `r${ordinal}` }] : [] },
    });
    (prisma.class.findMany as jest.Mock).mockResolvedValue([
      {
        id: "inst-A",
        schedulingPeriodStartsAt: new Date("2026-10-03T04:30:00Z"),
        appointment: {
          occurrences: [
            recorded(1, true),
            recorded(2, true),
            recorded(3, false),
          ],
        },
      },
      {
        id: "inst-Z",
        schedulingPeriodStartsAt: new Date("2026-11-01T04:30:00Z"),
        appointment: { occurrences: [recorded(1, false)] },
      },
    ]);
    const res = await getClassSource(new Request("http://localhost/x"), {
      params: Promise.resolve({ classId: "inst-B" }),
    });
    expect(await res.json()).toEqual({
      sourceId: "inst-A",
      options: [
        {
          id: "inst-Z",
          label: "Batch that started 1 Nov 2026, 10:00 am",
          recordedSessions: 0,
        },
        {
          id: "inst-A",
          label: "Batch that started 3 Oct 2026, 10:00 am",
          recordedSessions: 2,
        },
      ],
    });
    const { where } = (prisma.class.findMany as jest.Mock).mock.calls[0][0];
    expect(where).toMatchObject({
      classPlanId: "plan-1",
      id: { not: "inst-B" },
      deletedAt: null,
    });
    // The current pin stays listed so it can be cleared.
    expect(where.OR).toContainEqual({ id: "inst-A" });
  });

  const startedAt = (iso: string) => ({
    occurrences: [{ ordinal: 1, startsAt: new Date(iso), meeting: null }],
  });

  it("tells apart two batches that started on the same day at different times", async () => {
    (prisma.class.findFirst as jest.Mock).mockResolvedValue({
      classPlanId: "plan-1",
      sharedRecordingsFromId: null,
    });
    (prisma.class.findMany as jest.Mock).mockResolvedValue([
      {
        id: "inst-morning",
        schedulingPeriodStartsAt: new Date("2026-10-03T04:30:00Z"),
        appointment: startedAt("2026-10-03T04:30:00Z"),
      },
      {
        id: "inst-evening",
        schedulingPeriodStartsAt: new Date("2026-10-03T12:00:00Z"),
        appointment: startedAt("2026-10-03T12:00:00Z"),
      },
    ]);
    const res = await getClassSource(new Request("http://localhost/x"), {
      params: Promise.resolve({ classId: "inst-B" }),
    });
    const { options } = await res.json();
    expect(options).toEqual([
      {
        id: "inst-evening",
        label: "Batch that started 3 Oct 2026, 5:30 pm",
        recordedSessions: 0,
      },
      {
        id: "inst-morning",
        label: "Batch that started 3 Oct 2026, 10:00 am",
        recordedSessions: 0,
      },
    ]);
  });

  it("names a webinar's option a run, with its year and start time", async () => {
    (prisma.webinar.findFirst as jest.Mock).mockResolvedValue({
      webinarPlanId: "wplan-1",
      sharedRecordingsFromId: null,
    });
    (prisma.webinar.findMany as jest.Mock).mockResolvedValue([
      { id: "run-A", appointment: startedAt("2025-10-03T04:30:00Z") },
    ]);
    const res = await getWebinarSource(new Request("http://localhost/x"), {
      params: Promise.resolve({ webinarId: "run-B" }),
    });
    expect((await res.json()).options).toEqual([
      {
        id: "run-A",
        label: "Run that started 3 Oct 2025, 10:00 am",
        recordedSessions: 0,
      },
    ]);
  });

  it("keeps runs that started at the same minute in a stable order", async () => {
    (prisma.webinar.findFirst as jest.Mock).mockResolvedValue({
      webinarPlanId: "wplan-1",
      sharedRecordingsFromId: null,
    });
    const rows = ["run-C", "run-A"].map((id) => ({
      id,
      appointment: startedAt("2026-10-03T04:30:00Z"),
    }));
    const ids = async (found: typeof rows) => {
      (prisma.webinar.findMany as jest.Mock).mockResolvedValue(found);
      const res = await getWebinarSource(new Request("http://localhost/x"), {
        params: Promise.resolve({ webinarId: "run-B" }),
      });
      return (await res.json()).options.map((o: { id: string }) => o.id);
    };
    expect(await ids(rows)).toEqual(["run-A", "run-C"]);
    expect(await ids([...rows].reverse())).toEqual(["run-A", "run-C"]);
  });

  it("answers not found to a caller who does not own the plan", async () => {
    (prisma.class.findFirst as jest.Mock).mockResolvedValue(null);
    const res = await getClassSource(new Request("http://localhost/x"), {
      params: Promise.resolve({ classId: "inst-B" }),
    });
    expect(res.status).toBe(404);
    expect(prisma.class.findMany).not.toHaveBeenCalled();
  });
});

describe("the picker's contract", () => {
  it("sends only bodies the route's schema takes", () => {
    for (const value of [RECORDING_SOURCE_NONE, "inst-A", "c".repeat(25)]) {
      expect(
        recordingSourceBodySchema.safeParse(recordingSourceBody(value)).success,
      ).toBe(true);
    }
    expect(recordingSourceBody(RECORDING_SOURCE_NONE)).toEqual({
      sourceId: null,
    });
  });
});
