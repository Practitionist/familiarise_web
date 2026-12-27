/** @vitest-environment node */
import { beforeEach, expect, it, vi } from "vitest";
import { NextRequest, NextResponse } from "next/server";
const auth = vi.hoisted(() => vi.fn());
const freshness = vi.hoisted(() => vi.fn());
const createRequest = vi.hoisted(() => vi.fn());
const createItems = vi.hoisted(() => vi.fn());
const audit = vi.hoisted(() => vi.fn());
const transaction = vi.hoisted(() => vi.fn());
const findRequests = vi.hoisted(() => vi.fn());
const capacityRows = vi.hoisted(() => vi.fn());
const tx = vi.hoisted(() => ({
  appointment: { findMany: (...args: unknown[]) => capacityRows(...args) },
  maintenanceWindow: {
    findFirst: vi.fn(async function () {
      return { id: "window" };
    }),
  },
  maintenanceRemediation: {
    createMany: (...args: unknown[]) => createRequest(...args),
  },
  maintenanceRemediationItem: {
    createMany: (...args: unknown[]) => createItems(...args),
  },
}));
vi.mock("../../lib/auth-helpers", () => ({
  requireBackofficeSurface: (...args: unknown[]) => auth(...args),
}));
vi.mock("../../lib/auth/step-up", () => ({
  requireFreshSession: (...args: unknown[]) => freshness(...args),
}));
vi.mock("../../lib/backoffice/ops-action-log", () => ({
  recordOpsAction: (...args: unknown[]) => audit(...args),
  opsActorOf: (session: { user: { id: string; role: string } }) => ({
    userId: session.user.id,
    role: session.user.role,
  }),
}));
vi.mock("../../lib/observability/throttled-capture", () => ({
  captureThrottled: vi.fn(),
}));
vi.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: {
    $transaction: (run: (value: typeof tx) => Promise<unknown>) =>
      transaction(run),
    maintenanceWindow: { findFirst: async () => ({ id: "window" }) },
    maintenanceRemediation: {
      findMany: (...args: unknown[]) => findRequests(...args),
    },
    appointment: {
      findMany: async () => [
        {
          id: "booking",
          appointmentType: "CONSULTATION",
          occurrences: [
            {
              startsAt: new Date("2026-10-22T01:00Z"),
              endsAt: new Date("2026-10-22T02:00Z"),
            },
          ],
          participants: [],
          _count: { occurrences: 1, participants: 0, payments: 0 },
        },
      ],
    },
  },
}));
vi.mock("../../actions/maintenance/freeze-appointments", () => ({
  freezeAppointments: vi.fn(),
}));
vi.mock("../../lib/booking/transitions", () => ({
  SLOT_RESCHEDULABLE_FROM: ["SCHEDULED", "RESCHEDULED"],
}));
vi.mock("../../lib/cron/with-cron-lock", () => ({ withCronLock: vi.fn() }));
vi.mock("../../lib/maintenance-cron", () => ({
  assertNotInMaintenance: vi.fn(),
}));
import {
  POST,
  GET,
} from "../../app/api/admin/maintenance/booking-remediation/route";
import { previewRemediation } from "../../lib/maintenance-remediation";
const input = {
  windowId: "window",
  startsAt: "2026-10-22T01:00:00Z",
  endsAt: "2026-10-22T02:00:00Z",
};
const request = (body: unknown) =>
  new NextRequest("http://test/api/admin/maintenance/booking-remediation", {
    method: "POST",
    body: JSON.stringify(body),
  });
beforeEach(() => {
  vi.clearAllMocks();
  process.env.BETTER_AUTH_SECRET = "isolated-route-test-secret";
  auth.mockResolvedValue({ session: { user: { id: "admin", role: "ADMIN" } } });
  freshness.mockReturnValue(null);
  createRequest.mockResolvedValue({ count: 1 });
  transaction.mockImplementation((run) => run(tx));
  findRequests.mockResolvedValue([]);
  capacityRows.mockResolvedValue([
    { id: "booking", _count: { occurrences: 1, participants: 0, payments: 0 } },
  ]);
});
it("requires the maintenance surface before previewing or queueing", async () => {
  auth.mockResolvedValue({
    error: NextResponse.json({ error: "Forbidden" }, { status: 403 }),
  });
  expect((await POST(request(input))).status).toBe(403);
  expect(auth).toHaveBeenCalledWith("maintenance.manage");
  expect(transaction).not.toHaveBeenCalled();
});
it("requires a fresh session before accepting confirmation", async () => {
  freshness.mockReturnValue(
    NextResponse.json({ error: "Re-authenticate" }, { status: 401 }),
  );
  expect((await POST(request(input))).status).toBe(401);
  expect(transaction).not.toHaveBeenCalled();
});
it("commits the request, selected items and ADMIN audit through the same transaction", async () => {
  const preview = await previewRemediation(input, "admin");
  const response = await POST(
    request({
      token: preview.token,
      confirmation: preview.confirmation,
      reason: "Bookings disrupted by maintenance",
    }),
  );
  expect(response.status).toBe(202);
  expect(createItems).toHaveBeenCalledWith({
    data: [{ remediationId: expect.any(String), appointmentId: "booking" }],
  });
  expect(audit).toHaveBeenCalledWith(
    tx,
    expect.objectContaining({
      actorUserId: "admin",
      actorRole: "ADMIN",
      action: "maintenance.booking-remediation.confirm",
    }),
  );
  expect(transaction).toHaveBeenCalledTimes(1);
});
it("reuses a confirmed request without duplicate items or audit rows", async () => {
  createRequest.mockResolvedValue({ count: 0 });
  const preview = await previewRemediation(input, "admin");
  expect(
    (
      await POST(
        request({
          token: preview.token,
          confirmation: preview.confirmation,
          reason: "Retry confirmed maintenance request",
        }),
      )
    ).status,
  ).toBe(202);
  expect(createItems).not.toHaveBeenCalled();
  expect(audit).not.toHaveBeenCalled();
});
it("returns a safe operational failure when the durable transaction fails", async () => {
  transaction.mockRejectedValue(
    new Error('relation "MaintenanceRemediation" missing'),
  );
  const preview = await previewRemediation(input, "admin");
  const response = await POST(
    request({
      token: preview.token,
      confirmation: preview.confirmation,
      reason: "Bookings disrupted by maintenance",
    }),
  );
  expect(response.status).toBe(503);
  expect(JSON.stringify(await response.json())).not.toContain("relation");
});
it("bounds request history and scopes it to the chosen window", async () => {
  const response = await GET(
    new NextRequest(
      "http://test/api/admin/maintenance/booking-remediation?windowId=window",
    ),
  );
  expect(response.status).toBe(200);
  expect(findRequests).toHaveBeenCalledWith(
    expect.objectContaining({
      where: { windowId: "window" },
      take: 10,
      select: expect.objectContaining({
        items: expect.objectContaining({ take: 20 }),
      }),
    }),
  );
});

it("rechecks capacity after preview and refuses a booking that grew before confirmation", async () => {
  const preview = await previewRemediation(input, "admin");
  capacityRows.mockResolvedValue([
    {
      id: "booking",
      _count: { occurrences: 1, participants: 9000, payments: 1 },
    },
  ]);
  const response = await POST(
    request({
      token: preview.token,
      confirmation: preview.confirmation,
      reason: "Confirmed disruption recovery",
    }),
  );
  expect(response.status).toBe(400);
  expect(createRequest).not.toHaveBeenCalled();
  expect(createItems).not.toHaveBeenCalled();
  expect(audit).not.toHaveBeenCalled();
});
