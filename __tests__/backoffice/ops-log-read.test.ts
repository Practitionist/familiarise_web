/**
 * @vitest-environment node
 */

/**
 * The audit read: a STAFF viewer gets their own rows whatever actor they ask
 * for, on a page, in an export and in the filter options; an ADMIN may filter
 * by any actor. A day range and the staff-refunds preset narrow the same read.
 */

import { describe, expect, it, vi } from "vitest";
const findMany = vi.hoisted(() => vi.fn(async (_a: unknown) => []));
const groupBy = vi.hoisted(() =>
  vi.fn(
    async (
      _a: unknown,
    ): Promise<{ action: string; targetKind: string }[]> => [],
  ),
);
vi.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: {
    opsActionLog: {
      findMany: (a: unknown) => findMany(a),
      groupBy: (a: unknown) => groupBy(a),
      count: async () => 0,
    },
  },
}));

import { CSV_EXPORT_ROW_CAP } from "../../lib/backoffice/csv-export";
import {
  exportOpsLog,
  opsLogWhere,
  readOpsLog,
  readOpsLogFilterOptions,
} from "../../lib/backoffice/ops-log-read";

const whereOf = () =>
  (findMany.mock.calls.at(-1)?.[0] as { where: Record<string, unknown> }).where;

it("pins a staff viewer to their own rows", async () => {
  await readOpsLog({
    viewer: { userId: "0193a8b2-0000-7000-8000-000000000051", role: "STAFF" },
    filters: {
      actorUserId: "0193a8b2-0000-7000-8000-0000000000ad",
      surface: "refunds.manage",
    },
    page: 1,
  });
  expect(whereOf()).toEqual({
    actorUserId: "0193a8b2-0000-7000-8000-000000000051",
    surface: "refunds.manage",
  });
});

it("lets an admin filter by any actor, or read every row", async () => {
  await readOpsLog({
    viewer: { userId: "0193a8b2-0000-7000-8000-0000000000ad", role: "ADMIN" },
    filters: { actorUserId: "0193a8b2-0000-7000-8000-000000000051" },
    page: 1,
  });
  expect(whereOf()).toEqual({
    actorUserId: "0193a8b2-0000-7000-8000-000000000051",
  });
  await readOpsLog({
    viewer: { userId: "0193a8b2-0000-7000-8000-0000000000ad", role: "ADMIN" },
    filters: {},
    page: 1,
  });
  expect(whereOf()).toEqual({});
});

it("filters by action, and starts a date-only since at IST midnight", async () => {
  await readOpsLog({
    viewer: { userId: "0193a8b2-0000-7000-8000-0000000000ad", role: "ADMIN" },
    filters: { action: "support.refund.review", since: "2026-10-01" },
    page: 1,
  });
  expect(whereOf()).toEqual({
    action: "support.refund.review",
    createdAt: { gte: new Date("2026-09-30T18:30:00.000Z") },
  });
});

it("reads a since instant exactly, as the spend drill-through sends it", async () => {
  await readOpsLog({
    viewer: { userId: "0193a8b2-0000-7000-8000-0000000000ad", role: "ADMIN" },
    filters: { since: "2026-09-22T02:00:00.000Z" },
    page: 1,
  });
  expect(whereOf()).toEqual({
    createdAt: { gte: new Date("2026-09-22T02:00:00.000Z") },
  });
  await readOpsLog({
    viewer: { userId: "0193a8b2-0000-7000-8000-0000000000ad", role: "ADMIN" },
    filters: { since: "2026-10-01T07:30:00+05:30" },
    page: 1,
  });
  expect(whereOf()).toEqual({
    createdAt: { gte: new Date("2026-10-01T02:00:00.000Z") },
  });
});

const ADMIN = { userId: "0193a8b2-0000-7000-8000-0000000000ad", role: "ADMIN" };
const STAFF = { userId: "0193a8b2-0000-7000-8000-000000000051", role: "STAFF" };

describe("until", () => {
  it("runs a date-only until to the end of that India day", () => {
    expect(
      opsLogWhere(ADMIN, { since: "2026-10-01", until: "2026-10-02" }),
    ).toEqual({
      createdAt: {
        gte: new Date("2026-09-30T18:30:00.000Z"),
        lt: new Date("2026-10-02T18:30:00.000Z"),
      },
    });
    expect(opsLogWhere(ADMIN, { until: "2026-10-01" })).toEqual({
      createdAt: { lt: new Date("2026-10-01T18:30:00.000Z") },
    });
  });

  it("includes an until instant exactly", () => {
    expect(opsLogWhere(ADMIN, { until: "2026-10-01T07:30:00+05:30" })).toEqual({
      createdAt: { lte: new Date("2026-10-01T02:00:00.000Z") },
    });
  });
});

describe("the staff-refunds preset", () => {
  const PRESET = {
    actorRole: "STAFF",
    OR: [
      {
        action: {
          in: [
            "support.refund.review",
            "support.charge.waive",
            "appointment.cancel.platform",
            "appointment.seat.remove",
          ],
        },
      },
      {
        action: {
          in: [
            "session.set-outcome",
            "session.confirm-outcome",
            "class.cancel-session",
          ],
        },
        after: { path: ["reservedPaise"], gt: 0 },
      },
    ],
  };

  it("is every refund a staff member sent, and every session decision that reserved one, for an admin", () => {
    expect(opsLogWhere(ADMIN, { preset: "staff-refunds" })).toEqual({
      AND: [PRESET],
    });
  });

  it("narrows with the other filters, and a staff viewer still reads only their own rows", () => {
    expect(
      opsLogWhere(STAFF, {
        preset: "staff-refunds",
        actorUserId: "0193a8b2-0000-7000-8000-0000000000ad",
        since: "2026-10-01",
      }),
    ).toEqual({
      actorUserId: "0193a8b2-0000-7000-8000-000000000051",
      createdAt: { gte: new Date("2026-09-30T18:30:00.000Z") },
      AND: [PRESET],
    });
  });

  it("counts the page's total with the list's own where", async () => {
    const page = await readOpsLog({
      viewer: ADMIN,
      filters: { preset: "staff-refunds" },
      page: 1,
    });
    expect(whereOf()).toEqual({ AND: [PRESET] });
    expect(page.total).toBe(0);
  });
});

describe("export", () => {
  it("reads the page's own where and order without paging, one row past the cap", async () => {
    await readOpsLog({ viewer: ADMIN, filters: { action: "x" }, page: 3 });
    const page = findMany.mock.calls.at(-1)?.[0] as Record<string, unknown>;
    await exportOpsLog({ viewer: ADMIN, filters: { action: "x" } });
    const exported = findMany.mock.calls.at(-1)?.[0] as Record<string, unknown>;
    expect(exported.where).toEqual(page.where);
    expect(exported.orderBy).toEqual(page.orderBy);
    expect(exported.take).toBe(CSV_EXPORT_ROW_CAP + 1);
    expect(exported.skip).toBeUndefined();
  });

  it("pins a staff viewer's export to their own rows", async () => {
    await exportOpsLog({
      viewer: STAFF,
      filters: { actorUserId: "0193a8b2-0000-7000-8000-0000000000ad" },
    });
    expect(whereOf()).toEqual({
      actorUserId: "0193a8b2-0000-7000-8000-000000000051",
    });
  });
});

describe("filter options", () => {
  it("offers the distinct actions and record kinds of the rows the viewer may read, in one grouped read", async () => {
    groupBy.mockResolvedValueOnce([
      { action: "refund.issue", targetKind: "Payment" },
      { action: "payout.approve", targetKind: "ExpertPayout" },
      { action: "refund.issue", targetKind: "Appointment" },
    ]);
    expect(
      await readOpsLogFilterOptions(
        "0193a8b2-0000-7000-8000-0000000000ad",
        "ADMIN",
      ),
    ).toEqual({
      actions: ["payout.approve", "refund.issue"],
      targetKinds: ["Appointment", "ExpertPayout", "Payment"],
    });
    expect(groupBy).toHaveBeenCalledTimes(1);
    expect(groupBy).toHaveBeenCalledWith({
      by: ["action", "targetKind"],
      where: {},
    });
  });

  it("reads a staff viewer's options from their own rows", async () => {
    await readOpsLogFilterOptions(
      "0193a8b2-0000-7000-8000-000000000051",
      "STAFF",
    );
    expect(groupBy).toHaveBeenLastCalledWith({
      by: ["action", "targetKind"],
      where: { actorUserId: "0193a8b2-0000-7000-8000-000000000051" },
    });
  });
});
