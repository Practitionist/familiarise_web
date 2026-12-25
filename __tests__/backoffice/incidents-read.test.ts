/**
 * @vitest-environment node
 */

/**
 * The Incidents list: newest first, filtered to open or resolved by whether
 * the incident has settled, and each remedy that gave up is listed with the
 * payment it was to refund, for a viewer who may act on an incident. Anyone
 * else is given the counts alone.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
const mockIncident = vi.hoisted(() => ({
  count: vi.fn(),
  findMany: vi.fn(),
}));
const mockRemedy = vi.hoisted(() => ({
  groupBy: vi.fn(),
  findMany: vi.fn(),
}));
const mockSignalReads = vi.hoisted(() => vi.fn());
vi.mock("@/lib/prisma", () => ({
  __esModule: true,
  get default() {
    // The outage suggestions read three more tables; they are empty here.
    const none = (model: string) => ({
      findMany: async (args: unknown) => {
        mockSignalReads(model, args);
        return [];
      },
    });
    return {
      platformIncident: mockIncident,
      incidentRemedy: mockRemedy,
      appointmentOccurrence: none("appointmentOccurrence"),
      meeting: none("meeting"),
      webhookEvent: none("webhookEvent"),
    };
  },
}));
const mockSurface = vi.hoisted(() => vi.fn());
vi.mock("@/lib/auth-helpers", () => ({
  requireBackofficeSurface: (...a: unknown[]) => mockSurface(...a),
}));
vi.mock("@/lib/backoffice/ops-action-log", () => ({
  withOpsAction: () => vi.fn(),
}));
vi.mock("@/lib/booking/platform-incidents", () => ({
  declareIncident: vi.fn(),
  incidentWindowSchema: vi.fn(),
}));

import { NextRequest } from "next/server";

import { GET } from "@/app/api/admin/incidents/route";
import {
  FAILED_REMEDIES_SHOWN,
  readIncidents,
  readIncidentSuggestions,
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
  vi.clearAllMocks();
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
      incidentId: "inc-1",
      kind: "REFUND_NOW",
      paymentId: "pay-1",
      lastError: "dead-letter: gateway refused the refund",
    },
    {
      id: "rem-2",
      incidentId: "inc-1",
      kind: "TRIAL_REOFFER",
      paymentId: null,
      lastError: null,
    },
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
        incidentId: { in: ["inc-1"] },
        doneAt: null,
        lastError: { startsWith: "dead-letter:" },
      }),
      orderBy: [{ incidentId: "asc" }, { dueAt: "asc" }, { id: "asc" }],
    }),
  );
  expect(mockRemedy.findMany.mock.calls[0][0].take).toBeGreaterThan(0);
});

it("reads the failed remedies of a whole page in one statement and keeps each incident's oldest few", async () => {
  mockIncident.findMany.mockResolvedValue([
    incident("inc-1", null),
    incident("inc-2", null),
    incident("inc-3", null),
  ]);
  mockRemedy.groupBy.mockImplementation(
    async (args: { where: { lastError?: unknown } }) =>
      args.where.lastError
        ? [
            { incidentId: "inc-1", _count: { _all: 14 } },
            { incidentId: "inc-3", _count: { _all: 1 } },
          ]
        : [],
  );
  // As the database orders them: by incident, then oldest first.
  const failed = (incidentId: string, n: number) => ({
    id: `${incidentId}-rem-${String(n).padStart(2, "0")}`,
    incidentId,
    kind: "REFUND_NOW",
    paymentId: null,
    lastError: "dead-letter: refused",
  });
  mockRemedy.findMany.mockResolvedValue([
    ...Array.from({ length: 14 }, (_, n) => failed("inc-1", n)),
    failed("inc-3", 0),
  ]);

  const { rows } = await readIncidents(1, null, DETAIL);

  expect(mockRemedy.findMany).toHaveBeenCalledTimes(1);
  expect(mockRemedy.findMany.mock.calls[0][0].where.incidentId).toEqual({
    in: ["inc-1", "inc-3"],
  });
  expect(rows[0].failedRemedies.map((r) => r.id)).toEqual(
    Array.from({ length: FAILED_REMEDIES_SHOWN }, (_, n) =>
      failed("inc-1", n),
    ).map((r) => r.id),
  );
  expect(rows[0].remedies.failed).toBe(14);
  expect(rows[1].failedRemedies).toEqual([]);
  expect(rows[2].failedRemedies.map((r) => r.id)).toEqual(["inc-3-rem-00"]);
});

it("reads each outage signal newest first, so a capped read keeps the latest", async () => {
  await readIncidentSuggestions(at("2026-12-09T06:30:00Z"));
  const orders = new Map(
    mockSignalReads.mock.calls.map(([model, args]) => [
      model,
      (args as { orderBy: unknown; take: number }).orderBy,
    ]),
  );
  expect(orders.get("appointmentOccurrence")).toEqual([
    { startsAt: "desc" },
    { id: "desc" },
  ]);
  expect(orders.get("meeting")).toEqual([{ endedAt: "desc" }, { id: "desc" }]);
  expect(orders.get("webhookEvent")).toEqual([
    { receivedAt: "desc" },
    { id: "desc" },
  ]);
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
    "sends the role %j the counts alone, and reads no remedy for them",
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
