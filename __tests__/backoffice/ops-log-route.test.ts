/**
 * @vitest-environment node
 */

/**
 * The audit log route: a staff member reads only their own rows on screen and
 * cannot take them as a file; `format=csv` answers an admin the filtered log.
 */

import { beforeEach, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

import { CSV_EXPORT_ROW_CAP } from "../../lib/backoffice/csv-export";

const mockFindMany = vi.hoisted(() => vi.fn());
const mockCount = vi.hoisted(() => vi.fn());
let mockViewer = vi.hoisted(() => ({
  id: "0193a8b2-0000-7000-8000-000000000051",
  role: "STAFF",
}));

vi.mock("../../lib/auth-helpers", () => ({
  requireBackofficeSurface: async () => ({ session: { user: mockViewer } }),
}));
vi.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: {
    opsActionLog: {
      findMany: (...a: unknown[]) => mockFindMany(...a),
      count: (...a: unknown[]) => mockCount(...a),
      // A CSV export writes its own audit row before it answers the file.
      create: async () => ({ id: "export-audit" }),
    },
    // No row in these fixtures names a person or a booking.
    user: { findMany: async () => [] },
    appointment: { findMany: async () => [] },
    organization: { findMany: async () => [] },
    lead: { findMany: async () => [] },
    eventOccurrence: { findMany: async () => [] },
  },
}));

import { GET } from "../../app/api/admin/ops-actions/route";

const row = (overrides: Record<string, unknown> = {}) => ({
  id: "log-1",
  createdAt: new Date("2026-12-09T04:00:00.000Z"),
  actorUserId: "0193a8b2-0000-7000-8000-000000000051",
  actor: { name: "Asha Rao" },
  actorRole: "STAFF",
  surface: "supportRefunds.executeBounded",
  action: "support.refund.review",
  targetKind: "SupportFinancialRecommendation",
  targetId: "rec-1",
  reason: "=Course cancelled, refund agreed",
  before: null,
  after: { movedPaise: 120_000 },
  correlationId: null,
  ...overrides,
});

const get = (query: string) =>
  GET(new NextRequest(`http://test/api/admin/ops-actions${query}`));

beforeEach(() => {
  vi.clearAllMocks();
  mockViewer = { id: "0193a8b2-0000-7000-8000-000000000051", role: "STAFF" };
  mockFindMany.mockResolvedValue([]);
  mockCount.mockResolvedValue(0);
});

it("lists a staff member's own rows whatever actor the query names", async () => {
  const res = await get(
    "?actorUserId=0193a8b2-0000-7000-8000-0000000000ad&preset=staff-refunds",
  );
  expect(res.status).toBe(200);
  expect(mockFindMany.mock.calls[0][0].where).toMatchObject({
    actorUserId: "0193a8b2-0000-7000-8000-000000000051",
  });
});

it("refuses a staff member the file, even of their own rows", async () => {
  const res = await get("?format=csv");
  expect(res.status).toBe(403);
  expect(mockFindMany).not.toHaveBeenCalled();
});

it("exports the filtered log for an admin", async () => {
  mockViewer = { id: "0193a8b2-0000-7000-8000-0000000000ad", role: "ADMIN" };
  mockFindMany.mockResolvedValue([row()]);
  const res = await get(
    "?format=csv&actorUserId=0193a8b2-0000-7000-8000-000000000051&preset=staff-refunds&until=2026-12-09",
  );
  expect(res.status).toBe(200);
  expect(res.headers.get("Content-Type")).toBe("text/csv; charset=utf-8");
  expect(res.headers.get("Content-Disposition")).toMatch(
    /^attachment; filename="audit-log-\d{4}-\d{2}-\d{2}\.csv"$/,
  );
  expect(mockCount).not.toHaveBeenCalled();
  const read = mockFindMany.mock.calls[0][0];
  expect(read.where).toEqual({
    actorUserId: "0193a8b2-0000-7000-8000-000000000051",
    createdAt: { lt: new Date("2026-12-09T18:30:00.000Z") },
    AND: [
      {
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
      },
    ],
  });
  expect(read.take).toBe(CSV_EXPORT_ROW_CAP + 1);
  expect(read.skip).toBeUndefined();

  const [header, line] = (await res.text()).replace("\uFEFF", "").split("\r\n");
  expect(header).toBe(
    "When (IST),Who,Role,Action,Record kind,Record ID,Person,Booking,Reason,Operator ID",
  );
  expect(line).toContain("2026-12-09 09:30");
  expect(line).toContain("Asha Rao");
  expect(line).toContain("support.refund.review");
  // A reason that starts a formula is exported as text.
  expect(line).toContain("'=Course cancelled");
});

it("lets an admin export another operator's rows", async () => {
  mockViewer = { id: "0193a8b2-0000-7000-8000-0000000000ad", role: "ADMIN" };
  await get("?format=csv&actorUserId=0193a8b2-0000-7000-8000-000000000051");
  expect(mockFindMany.mock.calls[0][0].where).toEqual({
    actorUserId: "0193a8b2-0000-7000-8000-000000000051",
  });
});

it("pages the same where when no format is named, and counts it for the preset's header", async () => {
  mockViewer = { id: "0193a8b2-0000-7000-8000-0000000000ad", role: "ADMIN" };
  mockCount.mockResolvedValue(12);
  const res = await get("?preset=staff-refunds&page=2");
  const body = await res.json();
  expect(body.total).toBe(12);
  expect(mockCount).toHaveBeenCalledWith({
    where: mockFindMany.mock.calls[0][0].where,
  });
  expect(mockFindMany.mock.calls[0][0]).toMatchObject({ skip: 50, take: 50 });
});

it.each(["?until=2026-13-01", "?preset=everything", "?format=xlsx"])(
  "refuses %s",
  async (query) => {
    const res = await get(query);
    expect(res.status).toBe(400);
    expect(mockFindMany).not.toHaveBeenCalled();
  },
);
