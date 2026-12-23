/**
 * @vitest-environment node
 */

/**
 * The admin subscriptions filters and stat counts bucket a row with no stored
 * plan end by its derived end, the same end the list renders for it.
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
vi.mock("../../lib/auth-helpers", () => ({
  requireBackofficeSurface: vi.fn(async function () {
    return { error: null };
  }),
}));
vi.mock("../../lib/backoffice/ops-action-log", () => ({
  withOpsAction: () => vi.fn(),
}));
vi.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: {
    mentorship: { findMany: vi.fn() },
    payment: { findMany: vi.fn(), count: vi.fn() },
  },
}));

import { NextRequest } from "next/server";
import prisma from "@/lib/prisma";
import { GET } from "@/app/api/admin/subscriptions/route";

const NOW = new Date("2026-10-29T12:00:00.000Z");
const DAY = 24 * 3_600_000;
const m = prisma as unknown as {
  mentorship: { findMany: Mock };
  payment: { findMany: Mock; count: Mock };
};

/** A pre-reset row: a one-month plan that started `daysAgo` days back. */
const legacy = (id: string, daysAgo: number) => ({
  id,
  planEndsAt: null,
  schedulingPeriodStartsAt: new Date(NOW.getTime() - daysAgo * DAY),
  schedulingTimezone: "UTC",
  mentorshipPlan: { durationInMonths: 1 },
});

beforeEach(() => {
  vi.useFakeTimers({ now: NOW });
  vi.clearAllMocks();
  m.mentorship.findMany.mockResolvedValue([
    legacy("sub-ended", 40),
    legacy("sub-soon", 28),
    legacy("sub-fresh", 3),
  ]);
  m.payment.findMany.mockResolvedValue([]);
  m.payment.count.mockResolvedValue(0);
});

afterEach(() => vi.useRealTimers());

const call = (status: string) =>
  GET(
    new NextRequest(
      `http://localhost/api/admin/subscriptions?status=${status}`,
    ),
  );

const nullArmIds = (where: {
  appointment: { mentorship: { OR: { id?: { in: string[] } }[] } };
}) => where.appointment.mentorship.OR.find((arm) => arm.id)?.id?.in;

describe("GET /api/admin/subscriptions — rows without a stored plan end", () => {
  it.each([
    ["expired", ["sub-ended"]],
    ["expiring_soon", ["sub-soon"]],
    ["active", ["sub-fresh"]],
  ])(
    "the %s filter includes them by their derived end",
    async (status, ids) => {
      expect((await call(status)).status).toBe(200);
      const where = m.payment.findMany.mock.calls[0][0].where;
      expect(where.appointment.mentorship.status).toEqual({
        not: "CANCELLED",
      });
      expect(nullArmIds(where)).toEqual(ids);
    },
  );

  it("counts them in the stat tiles, one bucket each", async () => {
    // The cancelled list's own total carries no plan-end arm.
    await call("cancelled");
    const counted = m.payment.count.mock.calls
      .map(([args]) => args.where)
      .filter((where) => where.appointment?.mentorship?.OR)
      .map(nullArmIds);
    expect(counted).toEqual([["sub-fresh"], ["sub-soon"], ["sub-ended"]]);
  });

  it("reads only uncancelled rows without a stored end", async () => {
    await call("expired");
    expect(m.mentorship.findMany.mock.calls[0][0].where).toEqual({
      planEndsAt: null,
      status: { not: "CANCELLED" },
    });
  });

  it("reads them in bounded keyset pages and stops at the cap", async () => {
    const page = (from: number) =>
      Array.from({ length: 500 }, (_, i) =>
        legacy(`sub-${String(from + i).padStart(5, "0")}`, 3),
      );
    m.mentorship.findMany.mockImplementation(
      async (args: { where: { id?: { gt: string } } }) => {
        const after = args.where.id?.gt;
        return page(after ? Number(after.slice(4)) + 1 : 0);
      },
    );

    expect((await call("active")).status).toBe(200);

    const reads = m.mentorship.findMany.mock.calls.map(([args]) => args);
    expect(reads).toHaveLength(10);
    expect(reads.every((r) => r.take === 500)).toBe(true);
    expect(reads[0].where.id).toBeUndefined();
    expect(reads[1].where.id).toEqual({ gt: "sub-00499" });
    expect(reads[1].orderBy).toEqual({ id: "asc" });
  });
});
