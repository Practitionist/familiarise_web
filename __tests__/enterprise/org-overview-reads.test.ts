/**
 * The Overview's reads: what counts as unsent, a delivery read that fails,
 * a program's deadline, which sessions are read first and every payout page.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const { delivery, rows, calls } = vi.hoisted(() => ({
  delivery: vi.fn(),
  rows: {} as Record<string, unknown>,
  calls: [] as { key: string; args: Record<string, unknown> }[],
}));

vi.mock("@/lib/prisma", () => ({
  default: new Proxy(
    {},
    {
      get: (_t, model: string) =>
        new Proxy(
          {},
          {
            get:
              (_m, method: string) => async (args: Record<string, unknown>) => {
                const key = `${model}.${method}`;
                calls.push({ key, args });
                if (key in rows) return rows[key];
                if (method === "count") return 0;
                if (method === "aggregate")
                  return { _count: { _all: 0 }, _sum: {}, _min: {} };
                return method === "findMany" ? [] : null;
              },
          },
        ),
    },
  ),
}));
vi.mock("@/lib/enterprise/invitation-email", () => ({
  readInvitationEmailDelivery: delivery,
}));
vi.mock("@/lib/enterprise/suspended-member-sessions", () => ({
  countSuspendedMemberUpcomingSessions: async () => 0,
  suspendedMemberAttendeeWhere: () => ({}),
}));
const scoped = vi.hoisted(() => vi.fn());
vi.mock("@/lib/api/scope/list-appointments", () => ({
  buildWhere: () => ({ organizationId: "org_1" }),
  listAppointmentsScoped: scoped,
  orgOwnedAppointmentWhere: () => ({}),
}));

import { fetchPayouts } from "@/app/dashboard/organization/[orgId]/home/overview-queries";
import { getOrgMemberUpcoming } from "@/lib/data/org-appointments";
import { resolveActivationSignals } from "@/lib/enterprise/org-activation-signals";

beforeEach(() => {
  calls.length = 0;
  for (const key of Object.keys(rows)) delete rows[key];
  delivery.mockReset().mockResolvedValue(new Map());
});

describe("unsent invitations", () => {
  beforeEach(() => {
    rows["invitation.findMany"] = ["a", "b", "c", "d"].map((id) => ({ id }));
  });

  it("counts a capped send with the ones never sent", async () => {
    delivery.mockResolvedValue(
      new Map([
        ["a", "daily_limit"],
        ["b", "sent"],
        ["c", "sending"],
        ["d", "not_sent"],
      ]),
    );
    const signals = await resolveActivationSignals("org_1");
    expect(signals.unsentInvitationCount).toBe(2);
    expect(signals.pendingInvitationCount).toBe(4);
  });

  it("is unknown, not zero, when delivery can't be read", async () => {
    delivery.mockRejectedValue(new Error("outbox down"));
    const signals = await resolveActivationSignals("org_1");
    expect(signals.unsentInvitationCount).toBeNull();
    expect(signals.pendingInvitationCount).toBe(4);
  });
});

it("a program's deadline is the first of its places to end", async () => {
  const place = (periodEnd: string) => ({
    programId: "p1",
    periodEnd: new Date(periodEnd),
    engagementsUsed: 1,
    consumedPaise: 0,
    program: {
      name: "Seats",
      type: "LICENSED_SEAT",
      licensedSeatConfig: { coveredEngagementsPerCycle: 2 },
      creditPoolConfig: null,
    },
  });
  rows["programAssignment.findMany"] = [
    place("2027-02-20T00:00:00Z"),
    place("2027-01-31T00:00:00Z"),
  ];
  const signals = await resolveActivationSignals("org_1");
  expect(signals.cappedProgram).toMatchObject({
    used: 2,
    total: 4,
    periodEnd: "2027-01-31T00:00:00.000Z",
  });
});

it("a member's bookings are chosen by session time, rejoinable ones included", async () => {
  rows["appointmentOccurrence.findMany"] = [{ appointmentId: "soon" }];
  scoped.mockResolvedValue({ items: [], total: 0, page: 1, perPage: 100 });
  const now = new Date("2027-01-12T10:00:00Z");
  await getOrgMemberUpcoming("org_1", "u1", now);

  const since = new Date("2027-01-12T09:30:00Z");
  const read = calls.find((c) => c.key === "appointmentOccurrence.findMany")!;
  expect(read.args).toMatchObject({
    orderBy: { startsAt: "asc" },
    take: 100,
    where: { endsAt: { gte: since } },
  });
  expect(scoped).toHaveBeenCalledWith(
    expect.objectContaining({
      occurrencesSince: since,
      extraWhere: { id: { in: ["soon"] } },
    }),
  );
});

it("an older payout past the first page still waits for approval", async () => {
  const payout = (platformApprovalRequiredAt: string | null) => ({
    amountPaise: 100,
    periodStart: "2026-12-01T00:00:00Z",
    periodEnd: "2026-12-31T00:00:00Z",
    platformApprovalRequiredAt,
  });
  const stats = { totalPaidPaise: 0, pendingPaise: 200, counts: {} };
  const answer = (data: unknown[], hasMore: boolean) =>
    new Response(JSON.stringify({ data, stats, pagination: { hasMore } }));
  const fetcher = vi
    .fn()
    .mockResolvedValueOnce(answer([payout("2027-01-01T00:00:00Z")], true))
    .mockResolvedValueOnce(answer([payout(null)], false));
  vi.stubGlobal("fetch", fetcher);

  const { awaiting } = await fetchPayouts("org_1");

  expect(awaiting).toMatchObject({ count: 1, amountPaise: 100 });
  expect(fetcher.mock.calls[1][0]).toContain("offset=1");
  vi.unstubAllGlobals();
});
