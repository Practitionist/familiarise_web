/**
 * @vitest-environment node
 */

/**
 * GET /api/admin/team/members: the roster with each member's open cases and
 * recent actions, each figure from one grouped read however many members
 * there are, and the action counts scoped as the audit log scopes its rows.
 */

import { afterEach, beforeEach, expect, it, vi } from "vitest";
vi.mock("@sentry/nextjs", () => ({ captureException: vi.fn() }));

const mockDb = vi.hoisted(() => ({
  user: { findMany: vi.fn() },
  session: { groupBy: vi.fn() },
  supportCase: { groupBy: vi.fn() },
  opsActionLog: { groupBy: vi.fn() },
}));
vi.mock("../../lib/prisma", () => ({
  __esModule: true,
  get default() {
    return mockDb;
  },
}));
vi.mock("../../lib/auth", () => ({ __esModule: true, auth: { api: {} } }));
vi.mock("../../lib/rate-limit", () => ({
  __esModule: true,
  applyRateLimit: vi.fn(async () => null),
  staffCreateLimiter: {},
}));
vi.mock("../../lib/observability/report", () => ({
  __esModule: true,
  reportSentryError: vi.fn(),
}));

const mockViewer = vi.hoisted(() => ({ id: "op-admin", role: "ADMIN" }));
vi.mock("../../lib/auth-helpers", () => ({
  __esModule: true,
  requireBackofficeSurface: async () => ({ session: { user: mockViewer } }),
}));

import { NextRequest } from "next/server";

import { GET } from "../../app/api/admin/team/members/route";
import { teamRosterSchema } from "../../app/dashboard/(backoffice)/[tree]/team/team-row-actions";
import { CASE_OPEN_WHERE } from "../../lib/support/inbox-query";

// 02:00 on 10 Dec in India, so seven days back is 3 Dec there and still 2 Dec in UTC.
const NOW = new Date("2026-12-09T20:30:00.000Z");
const WINDOW_START = new Date("2026-12-02T18:30:00.000Z");

const operator = (id: string, role: "ADMIN" | "STAFF") => ({
  id,
  name: id,
  email: `${id}@example.test`,
  role,
  banned: false,
  twoFactorEnabled: true,
  createdAt: new Date("2026-01-01T00:00:00.000Z"),
});

async function roster() {
  const res = await GET(new NextRequest("http://test/api/admin/team/members"));
  expect(res.status).toBe(200);
  return teamRosterSchema.parse(await res.json());
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.useFakeTimers({ now: NOW, toNotFake: ["nextTick"] });
  mockViewer.id = "op-admin";
  mockViewer.role = "ADMIN";
  mockDb.user.findMany.mockResolvedValue([
    operator("op-admin", "ADMIN"),
    operator("op-staff", "STAFF"),
    operator("op-idle", "STAFF"),
  ]);
  mockDb.session.groupBy.mockResolvedValue([]);
  mockDb.supportCase.groupBy.mockResolvedValue([
    { assignedToId: "op-staff", _count: { _all: 4 } },
  ]);
  mockDb.opsActionLog.groupBy.mockResolvedValue([
    { actorUserId: "op-admin", _count: { _all: 9 } },
    { actorUserId: "op-staff", _count: { _all: 2 } },
  ]);
});
afterEach(() => vi.useRealTimers());

it("counts open cases and recent actions with one grouped read each", async () => {
  const body = await roster();

  expect(mockDb.supportCase.groupBy).toHaveBeenCalledTimes(1);
  expect(mockDb.supportCase.groupBy).toHaveBeenCalledWith({
    by: ["assignedToId"],
    where: {
      ...CASE_OPEN_WHERE,
      assignedToId: { in: ["op-admin", "op-staff", "op-idle"] },
    },
    _count: { _all: true },
  });
  expect(mockDb.opsActionLog.groupBy).toHaveBeenCalledTimes(1);
  expect(mockDb.opsActionLog.groupBy).toHaveBeenCalledWith({
    by: ["actorUserId"],
    where: {
      actorUserId: { in: ["op-admin", "op-staff", "op-idle"] },
      createdAt: { gte: WINDOW_START },
    },
    _count: { _all: true },
  });

  const byId = new Map(body.members.map((m) => [m.id, m]));
  expect(byId.get("op-admin")).toMatchObject({
    openCases: 0,
    recentActions: 9,
  });
  expect(byId.get("op-staff")).toMatchObject({
    openCases: 4,
    recentActions: 2,
  });
  expect(byId.get("op-idle")).toMatchObject({ openCases: 0, recentActions: 0 });
});

it("names the India day the action counts start from, the day the audit link filters by", async () => {
  expect((await roster()).actionsSince).toBe("2026-12-03");
});

it("counts a staff viewer's own actions only, as the audit log shows them", async () => {
  mockViewer.id = "op-staff";
  mockViewer.role = "STAFF";
  mockDb.opsActionLog.groupBy.mockResolvedValue([
    { actorUserId: "op-staff", _count: { _all: 2 } },
  ]);

  const body = await roster();

  expect(
    mockDb.opsActionLog.groupBy.mock.calls[0][0].where.actorUserId,
  ).toEqual({ in: ["op-staff"] });
  const byId = new Map(body.members.map((m) => [m.id, m]));
  expect(byId.get("op-staff")?.recentActions).toBe(2);
  expect(byId.get("op-admin")?.recentActions).toBeNull();
  // Open cases are the inbox's, which every operator reads.
  expect(byId.get("op-staff")?.openCases).toBe(4);
});

it("answers an empty roster without the grouped reads", async () => {
  mockDb.user.findMany.mockResolvedValue([]);
  expect(await roster()).toEqual({ members: [], actionsSince: "2026-12-03" });
  expect(mockDb.supportCase.groupBy).not.toHaveBeenCalled();
  expect(mockDb.opsActionLog.groupBy).not.toHaveBeenCalled();
});
