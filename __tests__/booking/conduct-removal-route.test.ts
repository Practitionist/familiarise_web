/** @vitest-environment node */
/** Who may remove for conduct, through the roster door; the plan reader applies the collaborator WHERE as Postgres would. */

import { beforeEach, expect, it, vi, type Mock } from "vitest";
const mockSession = vi.hoisted(() => ({
  current: {
    id: "",
    role: "USER",
    expertProfileId: null as string | null,
  },
}));
const mockRemove = vi.hoisted(() => vi.fn());
const mockReport = vi.hoisted(() => vi.fn((..._args: unknown[]) => "event-1"));

vi.mock("@/lib/auth-helpers", async () => ({
  ...(await vi.importActual<typeof import("@/lib/auth-helpers")>(
    "@/lib/auth-helpers",
  )),
  requireApiAuth: async () => ({ session: { user: mockSession.current } }),
}));
vi.mock("@/lib/rate-limit", async () => ({
  ...(await vi.importActual<typeof import("@/lib/rate-limit")>(
    "@/lib/rate-limit",
  )),
  applyRateLimit: async () => null,
}));
vi.mock("@/lib/observability/report", async () => ({
  ...(await vi.importActual<typeof import("@/lib/observability/report")>(
    "@/lib/observability/report",
  )),
  reportSentryError: (...args: unknown[]) => mockReport(...args),
}));
vi.mock("@/lib/booking/conduct-removal", () => ({
  removeAttendeeForConduct: (...args: unknown[]) => mockRemove(...args),
}));

type CollaboratorRow = {
  expertProfileId: string;
  status: string;
  tier: string;
};
const mockPlan = vi.hoisted(() => ({
  expertProfileId: "profile-host",
  organizationId: null as string | null,
  /** How many active expert memberships the host holds in the owning organisation. */
  activeExpertMemberships: 0,
  collaborators: [
    {
      expertProfileId: "profile-cohost",
      status: "ACCEPTED",
      tier: "PRESENTER",
    },
    { expertProfileId: "profile-crew", status: "ACCEPTED", tier: "CREW" },
  ] as CollaboratorRow[],
}));

vi.mock("@/lib/prisma", () => ({
  __esModule: true,
  default: {
    appointment: {
      findFirst: vi.fn(
        async (args: {
          where: { webinarId?: string; id?: string };
          select: {
            webinar?: {
              select: {
                webinarPlan: {
                  select: {
                    collaborators: { where: CollaboratorRow };
                  };
                };
              };
            };
          };
        }) => {
          if (args.where.webinarId) return { id: "appt-1" };
          const want =
            args.select.webinar?.select.webinarPlan.select.collaborators.where;
          if (!want) return null;
          return {
            webinar: {
              webinarPlan: {
                expertProfileId: mockPlan.expertProfileId,
                organizationId: mockPlan.organizationId,
                collaborators: mockPlan.collaborators
                  .filter(
                    (c) =>
                      c.expertProfileId === want.expertProfileId &&
                      c.status === want.status &&
                      c.tier === want.tier,
                  )
                  .map((c) => ({ id: c.expertProfileId })),
              },
            },
            class: null,
          };
        },
      ),
    },
    orgMembership: {
      findFirst: vi.fn(async () => null),
      count: vi.fn(async () => mockPlan.activeExpertMemberships),
    },
  },
}));

import { handleGroupConductRemoval } from "@/lib/api/participants/group-participants-route";

const body = { targetUserId: "learner-2", reason: "DISRUPTIVE" };
const post = () =>
  handleGroupConductRemoval(
    new Request("http://test/api/participants/webinar/w1/remove", {
      method: "POST",
      body: JSON.stringify(body),
    }),
    "webinar",
    "w1",
  );

beforeEach(() => {
  mockRemove.mockReset();
  mockRemove.mockResolvedValue({
    caseId: "case-1",
    caseReference: "SR-1",
    earningsHeld: true,
  });
});

it.each([
  ["the host", "EXPERT", "profile-host"],
  ["an accepted co-host", "EXPERT", "profile-cohost"],
  ["staff", "STAFF", null],
])("%s may remove", async (_who, role, profileId) => {
  mockSession.current = { id: "caller", role, expertProfileId: profileId };
  const response = await post();
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({
    removed: true,
    caseReference: "SR-1",
    earningsHeld: true,
  });
  expect(mockRemove).toHaveBeenCalledWith(
    expect.objectContaining({
      appointmentId: "appt-1",
      targetUserId: "learner-2",
      actorUserId: "caller",
      reason: "DISRUPTIVE",
      note: undefined,
      authorizeTx: expect.any(Function),
    }),
  );
});

it.each([
  ["a crew collaborator", "EXPERT", "profile-crew"],
  ["another attendee", "LEARNER", null],
])(
  "%s may not remove, and reads what a missing event answers",
  async (_who, role, profileId) => {
    mockSession.current = { id: "caller", role, expertProfileId: profileId };
    const response = await post();
    expect(response.status).toBe(404);
    expect(mockRemove).not.toHaveBeenCalled();
  },
);

it("on an organisation's plan the host may remove only while an active expert of that organisation", async () => {
  mockSession.current = {
    id: "caller",
    role: "USER",
    expertProfileId: "profile-host",
  };
  mockPlan.organizationId = "org-1";
  try {
    mockPlan.activeExpertMemberships = 1;
    expect((await post()).status).toBe(200);
    const { orgMembership: membership } = (await import("@/lib/prisma"))
      .default as unknown as {
      orgMembership: { count: Mock };
    };
    expect(membership.count).toHaveBeenCalledWith({
      where: {
        organizationId: "org-1",
        expertProfileId: "profile-host",
        status: "ACTIVE",
        persona: "EXPERT",
      },
    });

    mockRemove.mockClear();
    mockPlan.activeExpertMemberships = 0;
    expect((await post()).status).toBe(404);
    expect(mockRemove).not.toHaveBeenCalled();
  } finally {
    mockPlan.organizationId = null;
  }
});

it.each([["%20"], ["x".repeat(65)]])(
  "refuses a malformed event id %#",
  async (eventId) => {
    mockSession.current = {
      id: "caller",
      role: "USER",
      expertProfileId: "profile-host",
    };
    const prisma = (await import("@/lib/prisma")).default as unknown as {
      appointment: { findFirst: Mock };
    };
    prisma.appointment.findFirst.mockClear();
    const response = await handleGroupConductRemoval(
      new Request("http://test/remove", {
        method: "POST",
        body: JSON.stringify(body),
      }),
      "webinar",
      decodeURIComponent(eventId),
    );
    expect(response.status).toBe(400);
    expect(prisma.appointment.findFirst).not.toHaveBeenCalled();
  },
);

it("answers a bad body with a plain sentence, never the schema's internals", async () => {
  mockSession.current = {
    id: "caller",
    role: "USER",
    expertProfileId: "profile-host",
  };
  const response = await handleGroupConductRemoval(
    new Request("http://test/remove", {
      method: "POST",
      body: JSON.stringify({ targetUserId: "learner-2", reason: "OTHER" }),
    }),
    "webinar",
    "w1",
  );
  expect(response.status).toBe(400);
  expect(await response.json()).toEqual({
    error: "Choose a reason, and say why when the reason is Other.",
  });
});

it("reports an unexpected failure to Sentry once, through the reporter that flushes before the function freezes", async () => {
  mockSession.current = {
    id: "caller",
    role: "USER",
    expertProfileId: "profile-host",
  };
  const fault = new Error("connection reset");
  mockRemove.mockRejectedValue(fault);
  const response = await post();
  expect(response.status).toBe(500);
  expect(mockReport).toHaveBeenCalledTimes(1);
  expect(mockReport).toHaveBeenCalledWith(
    fault,
    expect.objectContaining({ subsystem: "bookings", op: "conduct-removal" }),
  );
});
