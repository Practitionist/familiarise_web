/**
 * @vitest-environment node
 */

/**
 * GET /api/participants/webinar/[webinarId]: the plan's own expert reads the
 * roster with what each seat paid, a presenter reads the roster alone, and
 * crew get the 404 of a missing event. On an organisation's plan the named
 * expert is its own expert only while an active expert member, and a member
 * admitted by the organisation alone reads no price.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
import type { CollaboratorTier } from "@prisma/client";

import { matchesWhere, type Where } from "../fixtures/mem-db";

const mockRosterDb = vi.hoisted(() => ({
  webinar: { findFirst: vi.fn() },
  class: { findFirst: vi.fn() },
  payment: { findMany: vi.fn() },
  appointmentWaitlist: { count: vi.fn(async () => 0) },
  webinarPlan: { findUnique: vi.fn() },
  classPlan: { findUnique: vi.fn() },
  expertProfile: { findFirst: vi.fn() },
  collaborator: { findFirst: vi.fn() },
  orgMembership: { findUnique: vi.fn(), count: vi.fn() },
  // The roster also lists removed attendees and each seat's trail: none here.
  appointmentParticipant: { findMany: vi.fn(async () => []) },
  bookingStatusHistory: { findMany: vi.fn(async () => []) },
}));
const mockRosterAuth = vi.hoisted(() => vi.fn());

vi.mock("@/lib/booking/event-waitlist", () => ({
  stageSeatOpenedNotices: vi.fn(),
  finishSeatOpenedNotices: vi.fn(),
}));
vi.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: mockRosterDb,
}));
vi.mock("../../lib/auth-helpers", () => ({
  __esModule: true,
  requireApiAuth: (...a: unknown[]) => mockRosterAuth(...a),
  isPrivileged: (role: string) => role === "ADMIN" || role === "STAFF",
  forbiddenResponse: vi.fn(),
}));
vi.mock("../../lib/rate-limit", () => ({
  __esModule: true,
  applyRateLimit: vi.fn(async () => null),
  eventMutationLimiter: {},
  participantReadLimiter: {},
}));
vi.mock("../../lib/payments/operations/event-refunds", () => ({
  __esModule: true,
  refundRemovedAttendeeSeat: vi.fn(),
}));

const PROFILES: Record<string, string> = {
  "host-user": "host-profile",
  "cohost-user": "cohost-profile",
  "crew-user": "crew-profile",
};
const TEAM: Record<
  string,
  { id: string; status: string; tier: CollaboratorTier }
> = {
  "cohost-profile": { id: "collab-1", status: "ACCEPTED", tier: "PRESENTER" },
  "crew-profile": { id: "collab-2", status: "ACCEPTED", tier: "CREW" },
};

type ExpertStanding = "ACTIVE" | "SUSPENDED";

/** The team as the route selects it for the plan and for its `collaborators` key. */
const TEAM_ON_ROSTER = [
  ["collab-1", "CO_HOST", "PRESENTER", "cohost"],
  ["collab-2", "MODERATOR", "CREW", "crew"],
].map(([id, role, tier, who]) => ({
  id,
  role,
  tier,
  expertProfile: {
    id: `${who}-profile`,
    user: {
      id: `${who}-user`,
      name: who,
      email: `${who}@team.test`,
      image: `${who}.png`,
    },
  },
}));

/** The stored plan the route's own plan gate is answered against; `roles` adds active members by user id. */
const storedPlan = (
  organisationExpert?: ExpertStanding,
  roles: Record<string, string> = {},
  suspended: string[] = [],
) => ({
  expertProfileId: "host-profile",
  organizationId: organisationExpert ? "org-1" : null,
  organization: organisationExpert
    ? {
        status: "ACTIVE",
        orgMemberships: [
          {
            userId: "host-user",
            expertProfileId: "host-profile",
            status: organisationExpert,
            persona: "EXPERT",
          },
          ...Object.entries(roles).map(([userId, role]) => ({
            userId,
            expertProfileId: PROFILES[userId] ?? null,
            status: "ACTIVE",
            role,
          })),
          ...suspended.map((userId) => ({
            userId,
            expertProfileId: PROFILES[userId],
            status: "SUSPENDED",
            role: "MEMBER",
          })),
        ],
      }
    : null,
  collaborators: Object.entries(TEAM).map(([expertProfileId, row]) => ({
    ...row,
    expertProfileId,
    expertProfile: { deletedAt: null },
  })),
});

function seedWebinar(
  organisationExpert?: ExpertStanding,
  roles?: Record<string, string>,
  suspended?: string[],
) {
  const plan = storedPlan(organisationExpert, roles, suspended);
  mockRosterDb.webinar.findFirst.mockImplementation(
    async (args: { where: { webinarPlan: Where } }) =>
      matchesWhere(plan, args.where.webinarPlan)
        ? {
            id: "web-1",
            webinarPlanId: "plan-1",
            webinarPlan: {
              id: "plan-1",
              organizationId: plan.organizationId,
              collaborators: TEAM_ON_ROSTER,
            },
            appointment: {
              id: "appt-1",
              participants: [
                {
                  status: "CONFIRMED",
                  role: "LEARNER",
                  user: {
                    id: "buyer-a",
                    name: "Asha",
                    email: "a@x",
                    image: null,
                  },
                },
              ],
            },
          }
        : null,
  );
  mockRosterDb.payment.findMany.mockResolvedValue([
    {
      userId: "buyer-a",
      paymentStatus: "SUCCEEDED",
      paymentIntent: "order_roster_a",
      amountPaise: BigInt(50000),
      originalAmountPaise: BigInt(50000),
      currency: "INR",
      createdAt: new Date("2026-11-01T00:00:00Z"),
      refunds: [],
    },
  ]);
  mockRosterDb.webinarPlan.findUnique.mockResolvedValue({
    expertProfileId: plan.expertProfileId,
    organizationId: plan.organizationId,
    archivedAt: null,
    organization: plan.organization && { status: plan.organization.status },
  });
  mockRosterDb.orgMembership.count.mockImplementation(
    async (args: { where: Where }) =>
      (plan.organization?.orgMemberships ?? []).filter((m) =>
        matchesWhere({ ...m, organizationId: plan.organizationId }, args.where),
      ).length,
  );
  mockRosterDb.orgMembership.findUnique.mockImplementation(
    async (args: { where: { userId_organizationId: { userId: string } } }) =>
      plan.organization?.orgMemberships.find(
        (m) => m.userId === args.where.userId_organizationId.userId,
      ) ?? null,
  );
  mockRosterDb.expertProfile.findFirst.mockImplementation(
    async (args: { where: { userId: string } }) =>
      PROFILES[args.where.userId] ? { id: PROFILES[args.where.userId] } : null,
  );
  mockRosterDb.collaborator.findFirst.mockImplementation(
    async (args: { where: { expertProfileId: string } }) =>
      TEAM[args.where.expertProfileId] ?? null,
  );
}

// Loaded here so that a cold transform is not counted against the first test.
await import("../../app/api/participants/webinar/[webinarId]/route");

async function readAs(id: string) {
  mockRosterAuth.mockResolvedValue({
    session: {
      user: { id, role: "USER", expertProfileId: PROFILES[id] },
    },
  });
  const { GET } =
    await import("../../app/api/participants/webinar/[webinarId]/route");
  const res = await GET(new Request("http://x"), {
    params: Promise.resolve({ webinarId: "web-1" }),
  });
  return {
    status: res.status,
    body: res.status === 200 ? ((await res.json()) as object) : null,
  };
}

beforeEach(() => vi.clearAllMocks());

describe("group roster audience", () => {
  it("the plan's own expert reads the roster and what each seat paid", async () => {
    seedWebinar();
    const { status, body } = await readAs("host-user");
    expect(status).toBe(200);
    expect(body).toHaveProperty("participants.0.id", "buyer-a");
    expect(body).toHaveProperty("seatPayments.0.userId", "buyer-a");
  });

  it("a presenter reads the roster, and no payment is read for them", async () => {
    seedWebinar();
    const { status, body } = await readAs("cohost-user");
    expect(status).toBe(200);
    expect(body).toHaveProperty("participants.0.id", "buyer-a");
    expect(body).not.toHaveProperty("seatPayments");
    expect(mockRosterDb.payment.findMany).not.toHaveBeenCalled();
  });

  it("crew get the 404 of a missing event", async () => {
    seedWebinar();
    const { status } = await readAs("crew-user");
    expect(status).toBe(404);
  });

  it("on an organisation's plan the named expert reads it only while an active expert of that organisation", async () => {
    seedWebinar("ACTIVE");
    const active = await readAs("host-user");
    expect(active.status).toBe(200);
    expect(active.body).toHaveProperty("seatPayments.0.userId", "buyer-a");

    seedWebinar("SUSPENDED");
    const lapsed = await readAs("host-user");
    expect(lapsed.status).toBe(404);
    // A presenter's place on the plan does not depend on the named expert's standing.
    expect((await readAs("cohost-user")).status).toBe(200);
  });

  it("a presenter the plan's organisation has suspended gets the 404 of a missing event", async () => {
    seedWebinar("ACTIVE", {}, ["cohost-user"]);
    expect((await readAs("cohost-user")).status).toBe(404);
  });

  it.each([
    ["a support member", "support-user", "SUPPORT", false],
    ["an owner", "owner-user", "OWNER", false],
    ["a presenter who is the owner", "cohost-user", "OWNER", true],
    [
      "a presenter who is the billing admin",
      "cohost-user",
      "BILLING_ADMIN",
      true,
    ],
  ])(
    "%s of the plan's organisation reads the roster, and what each seat paid only as its presenter in a role that reads money",
    async (_name, userId, role, paid) => {
      seedWebinar("ACTIVE", { [userId]: role });
      const { status, body } = await readAs(userId);
      expect(status).toBe(200);
      expect(body).toHaveProperty("participants.0.id", "buyer-a");
      expect(body !== null && "seatPayments" in body).toBe(paid);
      // Only a role that may remove someone is told where a refund goes.
      expect(body !== null && "refundPlaces" in body).toBe(role === "OWNER");
    },
  );

  it("sends the collaborators' email addresses to the plan's manager alone", async () => {
    seedWebinar("ACTIVE", { "owner-user": "OWNER", "support-user": "SUPPORT" });
    for (const manager of ["host-user", "owner-user"]) {
      const { body } = await readAs(manager);
      expect(body).toHaveProperty("collaborators", TEAM_ON_ROSTER);
    }
    for (const reader of ["cohost-user", "support-user"]) {
      const { status, body } = await readAs(reader);
      expect(status).toBe(200);
      expect(body).toMatchObject({
        collaborators: [
          {
            role: "CO_HOST",
            expertProfile: { user: { name: "cohost", image: "cohost.png" } },
          },
          { role: "MODERATOR" },
        ],
      });
      // The plan inside the event carries the same team, so the whole answer is read.
      expect(JSON.stringify(body)).not.toContain("@team.test");
    }
  });

  it("withholds the addresses on a class as on a webinar", async () => {
    seedWebinar();
    mockRosterDb.class.findFirst.mockResolvedValue({
      id: "cls-1",
      classPlanId: "plan-1",
      classPlan: { id: "plan-1", collaborators: TEAM_ON_ROSTER },
      appointment: null,
    });
    mockRosterDb.classPlan.findUnique.mockImplementation(
      mockRosterDb.webinarPlan.findUnique,
    );
    const { GET } =
      await import("../../app/api/participants/class/[classId]/route");
    const read = async (id: string) => {
      mockRosterAuth.mockResolvedValue({
        session: { user: { id, role: "USER", expertProfileId: PROFILES[id] } },
      });
      const res = await GET(new Request("http://x"), {
        params: Promise.resolve({ classId: "cls-1" }),
      });
      return JSON.stringify(await res.json());
    };
    expect(await read("cohost-user")).toMatch(/"name":"crew"/);
    expect(await read("cohost-user")).not.toContain("@team.test");
    expect(await read("host-user")).toContain("crew@team.test");
  });

  it("does not open for a billing admin, who reads money on the billing and payout pages", async () => {
    seedWebinar("ACTIVE", { "billing-user": "BILLING_ADMIN" });
    expect((await readAs("billing-user")).status).toBe(404);
    expect(mockRosterDb.payment.findMany).not.toHaveBeenCalled();
  });
});
