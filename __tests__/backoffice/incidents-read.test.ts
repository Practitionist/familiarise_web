/**
 * @jest-environment node
 */

/**
 * The Incidents list: newest first, filtered to open or resolved by whether
 * the incident has settled, and each remedy that gave up is listed with the
 * payment it was to refund, for a viewer who may act on an incident. Anyone
 * else is given the counts alone.
 */

const mockIncident = {
  count: jest.fn(),
  findMany: jest.fn(),
};
const mockRemedy = {
  groupBy: jest.fn(),
  findMany: jest.fn(),
};
jest.mock("@/lib/prisma", () => ({
  __esModule: true,
  get default() {
    // The outage suggestions read three more tables; they are empty here.
    const none = { findMany: async () => [] };
    return {
      platformIncident: mockIncident,
      incidentRemedy: mockRemedy,
      appointmentOccurrence: none,
      meeting: none,
      webhookEvent: none,
    };
  },
}));
const mockSurface = jest.fn();
jest.mock("@/lib/auth-helpers", () => ({
  requireBackofficeSurface: (...a: unknown[]) => mockSurface(...a),
}));
jest.mock("@/lib/backoffice/ops-action-log", () => ({
  withOpsAction: () => jest.fn(),
}));
jest.mock("@/lib/booking/platform-incidents", () => ({
  declareIncident: jest.fn(),
  incidentWindowSchema: jest.fn(),
}));

import { NextRequest } from "next/server";

import { GET } from "@/app/api/admin/incidents/route";
import {
  FAILED_REMEDIES_SHOWN,
  readIncidents,
} from "@/lib/backoffice/incidents-read";

const DETAIL = { failedRemedyDetail: true };
const COUNTS_ONLY = { failedRemedyDetail: false };

const at = (iso: string) => new Date(iso);
const incident = (id: string, settledAt: Date | null) => ({
  id,
  startsAt: at("2026-12-01T10:00:00Z"),
  endsAt: at("2026-12-01T11:00:00Z"),
  reason: "Video provider outage",
  createdAt: at("2026-12-01T12:00:00Z"),
  enumeratedAt: at("2026-12-01T12:05:00Z"),
  reportedAt: null,
  settledAt,
  declaredByUser: { name: "Asha" },
});

beforeEach(() => {
  jest.clearAllMocks();
  mockSurface.mockResolvedValue({
    session: { user: { id: "op-1", role: "ADMIN" } },
  });
  mockIncident.count.mockResolvedValue(1);
  mockIncident.findMany.mockResolvedValue([incident("inc-1", null)]);
  mockRemedy.groupBy.mockResolvedValue([]);
  mockRemedy.findMany.mockResolvedValue([]);
});

/** Fourteen remedies of the incident gave up; the two oldest are stored like this. */
function serveFailedRemedies() {
  const failedGroup = (args: { where: { lastError?: unknown } }) =>
    args.where.lastError ? [{ incidentId: "inc-1", _count: { _all: 14 } }] : [];
  mockRemedy.groupBy.mockImplementation(async (args) => failedGroup(args));
  mockRemedy.findMany.mockResolvedValue([
    {
      id: "rem-1",
      kind: "REFUND_NOW",
      paymentId: "pay-1",
      lastError: "dead-letter: gateway refused the refund",
    },
    { id: "rem-2", kind: "TRIAL_REOFFER", paymentId: null, lastError: null },
  ]);
}

it("lists every incident newest first when no state is asked for", async () => {
  await readIncidents(2, null, DETAIL);
  expect(mockIncident.count).toHaveBeenCalledWith({ where: {} });
  expect(mockIncident.findMany).toHaveBeenCalledWith(
    expect.objectContaining({
      where: {},
      orderBy: [{ startsAt: "desc" }, { id: "desc" }],
      skip: 20,
      take: 20,
    }),
  );
});

it.each([
  ["open", { settledAt: null }],
  ["resolved", { settledAt: { not: null } }],
] as const)(
  "counts and lists the %s incidents by whether they have settled",
  async (state, where) => {
    await readIncidents(1, state, DETAIL);
    expect(mockIncident.count).toHaveBeenCalledWith({ where });
    expect(mockIncident.findMany.mock.calls[0][0].where).toEqual(where);
  },
);

it("lists the remedies that gave up with their payment, without the stored marker, and reads them only when there are some", async () => {
  await readIncidents(1, null, DETAIL);
  expect(mockRemedy.findMany).not.toHaveBeenCalled();

  serveFailedRemedies();
  const { rows } = await readIncidents(1, null, DETAIL);
  expect(rows[0].remedies.failed).toBe(14);
  expect(rows[0].failedRemedies).toEqual([
    {
      id: "rem-1",
      kind: "REFUND_NOW",
      paymentId: "pay-1",
      error: "gateway refused the refund",
    },
    { id: "rem-2", kind: "TRIAL_REOFFER", paymentId: null, error: "" },
  ]);
  expect(mockRemedy.findMany).toHaveBeenCalledWith(
    expect.objectContaining({
      where: expect.objectContaining({
        incidentId: "inc-1",
        doneAt: null,
        lastError: { startsWith: "dead-letter:" },
      }),
      orderBy: [{ dueAt: "asc" }, { id: "asc" }],
      take: FAILED_REMEDIES_SHOWN,
    }),
  );
});

it("gives the count of remedies that gave up without reading them when the detail is not asked for", async () => {
  serveFailedRemedies();
  const { rows } = await readIncidents(1, null, COUNTS_ONLY);
  expect(rows[0].remedies.failed).toBe(14);
  expect(rows[0].failedRemedies).toEqual([]);
  expect(mockRemedy.findMany).not.toHaveBeenCalled();
});

describe("GET /api/admin/incidents", () => {
  const get = (query: string) =>
    GET(new NextRequest(`http://localhost/api/admin/incidents${query}`));
  const firstIncident = async (role: string | undefined) => {
    mockSurface.mockResolvedValue({ session: { user: { id: "op-1", role } } });
    serveFailedRemedies();
    const body = (await (await get("")).json()) as {
      incidents: {
        remedies: { failed: number };
        failedRemedies: { error: string }[];
      }[];
    };
    return body.incidents[0];
  };

  it("is gated on incidents.read, the surface staff hold", async () => {
    await get("");
    expect(mockSurface).toHaveBeenCalledWith("incidents.read");
  });

  it("sends an admin the remedies that gave up, with why", async () => {
    const incident = await firstIncident("ADMIN");
    expect(incident.remedies.failed).toBe(14);
    expect(incident.failedRemedies.map((remedy) => remedy.error)).toEqual([
      "gateway refused the refund",
      "",
    ]);
  });

  it.each(["STAFF", "SUPPORT_LEAD", undefined])(
    "sends the role %p the counts alone, and reads no remedy for them",
    async (role) => {
      const incident = await firstIncident(role);
      expect(incident.remedies.failed).toBe(14);
      expect(incident.failedRemedies).toEqual([]);
      expect(mockRemedy.findMany).not.toHaveBeenCalled();
    },
  );

  it("passes a known state to the list and ignores an unknown one", async () => {
    await get("?state=resolved&page=2");
    expect(mockIncident.count).toHaveBeenLastCalledWith({
      where: { settledAt: { not: null } },
    });
    await get("?state=archived");
    expect(mockIncident.count).toHaveBeenLastCalledWith({ where: {} });
  });
});
