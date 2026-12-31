/** @vitest-environment node */

/**
 * The inbox's tab and chip counts come from one request and each is counted by
 * the predicate its list uses; the assignee pickers read every operator, unpaged.
 */

import { afterEach, beforeEach, expect, it, vi } from "vitest";
const mockGate = vi.hoisted(() => vi.fn());
vi.mock("../../lib/auth-helpers", () => ({
  __esModule: true,
  requireBackofficeSurface: (surface: string) => mockGate(surface),
}));
vi.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: {
    supportCase: {
      findMany: vi.fn(async () => []),
      count: vi.fn(async () => 0),
      fields: { statutoryDueAt: "statutoryDueAt" },
    },
    user: { findMany: vi.fn() },
  },
}));

import { NextResponse } from "next/server";

import prisma from "../../lib/prisma";
import { GET as getCounts } from "../../app/api/staff/support-inbox/counts/route";
import { GET as getOperators } from "../../app/api/staff/support-inbox/operators/route";
import { readInboxPage } from "../../lib/support/case-read";
import {
  INBOX_CHIPS,
  INBOX_COUNTED_VIEWS,
  INBOX_TABS,
  inboxViewFilters,
} from "../../lib/support/inbox-query";

const db = vi.mocked(prisma, { deep: true });

beforeEach(() => {
  vi.clearAllMocks();
  mockGate.mockResolvedValue({
    session: { user: { id: "op-1", role: "STAFF" } },
  });
  vi.useFakeTimers().setSystemTime(new Date("2026-12-09T10:00:00.000Z"));
});
afterEach(() => vi.useRealTimers());

it("has four tabs and five chips", () => {
  expect(INBOX_TABS).toEqual(["needs-reply", "mine", "unassigned", "all"]);
  expect(INBOX_CHIPS).toEqual([
    "sla-at-risk",
    "evidence-overdue",
    "appeals",
    "privacy",
    "financial-pending",
  ]);
});

it("counts every tab and chip in one request, each with its list's predicate", async () => {
  let n = 0;
  db.supportCase.count.mockImplementation((async () => (n += 1)) as never);
  const response = await getCounts();
  const { counts } = (await response.json()) as {
    counts: Record<string, number>;
  };
  expect(Object.keys(counts).sort()).toEqual([...INBOX_COUNTED_VIEWS].sort());
  const countWheres = db.supportCase.count.mock.calls.map(
    ([args]) => args?.where,
  );
  expect(countWheres).toHaveLength(INBOX_COUNTED_VIEWS.length);

  // The list of each view counts its total with the same where.
  for (const [at, view] of INBOX_COUNTED_VIEWS.entries()) {
    db.supportCase.count.mockClear();
    await readInboxPage(inboxViewFilters("op-1", view), 1);
    expect(db.supportCase.count.mock.calls[0][0]?.where).toEqual(
      countWheres[at],
    );
    expect(counts[view]).toBe(at + 1);
  }
});

it("lists every staff and admin account for the assignee pickers, unpaged", async () => {
  const operators = Array.from({ length: 73 }, (_, i) => ({
    id: `op-${i}`,
    name: `Operator ${i}`,
  }));
  db.user.findMany.mockResolvedValue(operators as never);
  const response = await getOperators();
  expect(
    ((await response.json()) as { operators: unknown[] }).operators,
  ).toEqual(operators);
  const args = db.user.findMany.mock.calls[0][0];
  expect(args?.where).toEqual({ role: { in: ["ADMIN", "STAFF"] } });
  expect(args).not.toHaveProperty("take");
  expect(args).not.toHaveProperty("skip");
  expect(args?.select).toEqual({ id: true, name: true });
});

it("gates both reads on the surface the case page uses, before any read", async () => {
  mockGate.mockResolvedValue({
    error: NextResponse.json({ code: "FORBIDDEN" }, { status: 403 }),
  });
  expect((await getCounts()).status).toBe(403);
  expect((await getOperators()).status).toBe(403);
  expect(mockGate.mock.calls).toEqual([["tickets.manage"], ["tickets.manage"]]);
  expect(db.supportCase.count).not.toHaveBeenCalled();
  expect(db.user.findMany).not.toHaveBeenCalled();
});
