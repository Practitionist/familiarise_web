/**
 * @jest-environment node
 */

// Settling an incident now refunds its seats, so the door refuses in DEGRADED,
// OFFLINE and an unreadable phase before the settlement runs, and always asks for REFUND.

import { NextRequest } from "next/server";

jest.mock("@sentry/nextjs", () => ({ captureException: jest.fn() }));
jest.mock("../../lib/observability/report", () => ({
  reportSentryError: jest.fn(),
}));
jest.mock("../../lib/auth-helpers", () => ({
  requireBackofficeSurface: async () => ({
    session: {
      user: { id: "op-1", role: "ADMIN" },
      session: { createdAt: new Date() },
    },
  }),
}));
jest.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: {
    opsActionLog: {
      create: jest.fn(async () => ({ id: "ops-row" })),
      updateMany: jest.fn(async () => ({ count: 1 })),
    },
  },
}));

const mockPhase = jest.fn<Promise<string | null>, unknown[]>();
jest.mock("../../lib/maintenance-cron", () => ({
  readMaintenancePhase: (...args: unknown[]) => mockPhase(...args),
}));

const mockSettle = jest.fn(async (..._args: unknown[]) => ({
  voided: 0,
  remediesDone: 1,
  deadLettered: 0,
  settled: true,
}));
jest.mock("../../scripts/appointments/settle-platform-incidents", () => ({
  settlePlatformIncidentForOne: (...args: unknown[]) => mockSettle(...args),
}));

import { POST as settle } from "../../app/api/admin/incidents/[incidentId]/settle/route";

const run = (body: Record<string, unknown> = { confirm: "REFUND" }) =>
  settle(
    new NextRequest("http://test/door", {
      method: "POST",
      body: JSON.stringify({
        reason: "Settle the outage refunds now",
        ...body,
      }),
    }),
    { params: Promise.resolve({ incidentId: "inc-1" }) },
  );

it("refuses a settle without the typed REFUND before anything runs: it refunds every affected booking", async () => {
  mockPhase.mockResolvedValue("OFF");
  const res = await run({});
  expect(res.status).toBe(400);
  expect(mockSettle).not.toHaveBeenCalled();
});

beforeEach(() => jest.clearAllMocks());

it.each([
  ["DEGRADED", "DEGRADED", "MAINTENANCE"],
  ["OFFLINE", "OFFLINE", "MAINTENANCE"],
  ["unreadable", null, "MAINTENANCE_STATE_UNREADABLE"],
])(
  "refuses with 503 and settles nothing when the phase is %s",
  async (_, phase, code) => {
    mockPhase.mockResolvedValue(phase);

    const res = await run();

    expect(res.status).toBe(503);
    expect((await res.json()).code).toBe(code);
    expect(mockSettle).not.toHaveBeenCalled();
  },
);

it("settles when the phase is OFF, trying the remedies that gave up again", async () => {
  mockPhase.mockResolvedValue("OFF");

  const res = await run();

  expect(res.status).toBe(200);
  expect(mockSettle).toHaveBeenCalledTimes(1);
  expect(mockSettle).toHaveBeenCalledWith("inc-1", { replayCapped: true });
});
