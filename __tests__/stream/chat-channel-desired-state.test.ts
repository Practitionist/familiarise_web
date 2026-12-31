/**
 * @vitest-environment node
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ChatChannelKind } from "@prisma/client";

const db = vi.hoisted(() => ({
  people: [] as {
    id: string;
    expertProfile: { id: string } | null;
    learnerProfile: { id: string } | null;
  }[],
  erased: [] as string[],
  consultations: [] as unknown[],
  mentorships: [] as unknown[],
  dmWebinars: [] as unknown[],
  events: [] as unknown[],
  maintenance: [] as string[],
  plans: [] as unknown[],
  operators: [] as { organizationId: string; userId: string }[],
  departures: [] as { organizationId: string; userId: string }[],
  orgs: [] as { id: string; status: string; deletedAt: Date | null }[],
}));

type Args = {
  where?: Record<string, unknown>;
  select?: Record<string, unknown>;
};

vi.mock("@/lib/prisma", () => ({
  __esModule: true,
  default: {
    user: {
      findMany: async (args: Args) =>
        args.where?.erasedAt
          ? db.erased.map((id) => ({ id }))
          : db.people.map((p) => ({
              ...p,
              erasedAt: db.erased.includes(p.id) ? new Date() : null,
            })),
    },
    consultation: { findMany: async () => db.consultations },
    mentorship: { findMany: async () => db.mentorships },
    webinar: {
      findMany: async (args: Args) =>
        args.select?.status ? db.events : db.dmWebinars,
    },
    class: { findMany: async () => [] },
    meeting: {
      findMany: async () =>
        db.maintenance.map((appointmentId) => ({
          occurrence: { appointmentId },
        })),
    },
    webinarPlan: { findMany: async () => db.plans },
    classPlan: { findMany: async () => [] },
    orgMembership: {
      findMany: async (args: Args) =>
        args.where?.status === "ACTIVE" ? db.operators : db.departures,
    },
    organization: { findMany: async () => db.orgs },
  },
}));

import { desiredChatChannelStates } from "@/lib/stream/chat-channel/desired-state";
import {
  CHAT_HISTORY_RETENTION_DAYS,
  CHAT_OPEN_DAYS,
  DAY_MS,
  frozenReason,
  nextDueAt,
  purgeBlockedUntil,
} from "@/lib/stream/chat-channel/rules";

const NOW = new Date("2026-12-16T12:00:00.000Z");
const daysAgo = (n: number) => new Date(NOW.getTime() - n * DAY_MS);
const EXPERT = "00000000-0000-7000-8000-00000000000a";
const LEARNER = "00000000-0000-7000-8000-00000000000b";
const ORG = "00000000-0000-7000-8000-0000000000c1";

function row(kind: ChatChannelKind, extra: Record<string, unknown> = {}) {
  return {
    id: `row-${kind}`,
    kind,
    streamChannelId: kind === "DIRECT" ? "dmh-pair" : "webinar-w1",
    webinarId: null,
    classId: null,
    webinarPlanId: null,
    classPlanId: null,
    userLowId: null,
    userHighId: null,
    organizationId: null,
    revision: 0,
    dirtyAt: null,
    attempts: 0,
    lastSessionEndsAt: null,
    frozenAt: null,
    frozenReason: null,
    purgedAt: null,
    purgeStartedAt: null,
    purgeTaskId: null,
    streamCreatedAt: null,
    createdAt: daysAgo(400),
    ...extra,
  };
}

const pairRow = (organizationId: string | null = null) =>
  row("DIRECT", {
    userLowId: EXPERT,
    userHighId: LEARNER,
    organizationId,
    streamChannelId: organizationId ? "dmo-org-pair" : "dmh-pair",
  });

function consultation(
  endedDaysAgo: number,
  organizationId: string | null = null,
) {
  return {
    requestedById: "lp-b",
    requestedAt: daysAgo(endedDaysAgo + 1),
    consultationPlan: { expertProfileId: "ep-a", organizationId },
    appointment: {
      organizationId: null,
      occurrences: [{ endsAt: daysAgo(endedDaysAgo) }],
    },
  };
}

function mentorship(endedDaysAgo: number) {
  return {
    status: "COMPLETED",
    requestedById: "lp-b",
    requestedAt: daysAgo(endedDaysAgo + 90),
    planEndsAt: null,
    schedulingPeriodStartsAt: null,
    schedulingTimezone: null,
    mentorshipPlan: {
      expertProfileId: "ep-a",
      organizationId: null,
      durationInMonths: 1,
    },
    appointment: {
      organizationId: null,
      occurrences: [{ endsAt: daysAgo(endedDaysAgo) }],
    },
  };
}

/** A webinar the learner holds a paid seat in, as the direct-chat read returns it. */
function seatedWebinar(endedDaysAgo: number) {
  return {
    webinarPlan: {
      expertProfileId: "ep-a",
      organizationId: null,
      collaborators: [],
    },
    appointment: {
      organizationId: null,
      createdAt: daysAgo(endedDaysAgo + 10),
      occurrences: [{ endsAt: daysAgo(endedDaysAgo) }],
      participants: [{ userId: LEARNER, organizationId: null }],
    },
  };
}

async function stateOf(r: ReturnType<typeof row>) {
  const states = await desiredChatChannelStates([r], NOW);
  return states.get(r.id)!;
}

beforeEach(() => {
  for (const key of Object.keys(db) as (keyof typeof db)[]) {
    (db[key] as unknown[]) = [];
  }
  db.people = [
    { id: EXPERT, expertProfile: { id: "ep-a" }, learnerProfile: null },
    { id: LEARNER, expertProfile: null, learnerProfile: { id: "lp-b" } },
  ];
});

describe("rules", () => {
  it("orders read-only reasons strongest first", () => {
    const readOnlyAt = daysAgo(1);
    expect(
      frozenReason(
        { memberErased: true, orgDeactivated: true, readOnlyAt },
        NOW,
      ),
    ).toBe("MEMBER_ERASED");
    expect(
      frozenReason(
        { orgDeactivated: true, maintenance: true, readOnlyAt },
        NOW,
      ),
    ).toBe("ORG_DEACTIVATED");
    expect(
      frozenReason(
        { maintenance: true, eventCancelled: true, readOnlyAt },
        NOW,
      ),
    ).toBe("MAINTENANCE");
    expect(frozenReason({ eventCancelled: true, readOnlyAt }, NOW)).toBe(
      "EVENT_CANCELLED",
    );
    expect(frozenReason({ readOnlyAt }, NOW)).toBe("DORMANT");
    expect(
      frozenReason({ readOnlyAt: new Date(NOW.getTime() + 1) }, NOW),
    ).toBeNull();
  });

  it("waits for the newest message to age past 180 days before a purge", () => {
    const young = new Date(
      NOW.getTime() - CHAT_HISTORY_RETENTION_DAYS * DAY_MS + 1,
    );
    expect(purgeBlockedUntil(young, NOW)?.getTime()).toBe(NOW.getTime() + 1);
    expect(
      purgeBlockedUntil(daysAgo(CHAT_HISTORY_RETENTION_DAYS), NOW),
    ).toBeNull();
    expect(purgeBlockedUntil(null, NOW)).toBeNull();
  });

  it("comes due at the earliest of the deadline, the purge and the audit", () => {
    const soon = new Date(NOW.getTime() + 60_000);
    expect(
      nextDueAt({ readOnlyAt: soon, purgeAt: null, frozen: null }, NOW),
    ).toEqual(soon);
    expect(
      nextDueAt({ readOnlyAt: null, purgeAt: null, frozen: null }, NOW),
    ).toEqual(new Date(NOW.getTime() + DAY_MS));
    expect(
      nextDueAt({ readOnlyAt: null, purgeAt: null, frozen: "DORMANT" }, NOW),
    ).toEqual(new Date(NOW.getTime() + 30 * DAY_MS));
  });
});

describe("a direct message", () => {
  it("requires both people and stays open up to 14 days after a one-off session", async () => {
    db.consultations = [consultation(13)];
    const state = await stateOf(pairRow());
    expect([...state.required.keys()].sort()).toEqual([EXPERT, LEARNER].sort());
    expect(state.frozen).toBeNull();
    expect(state.exists).toBe(true);
    expect(state.nextDueAt).toEqual(
      new Date(daysAgo(13).getTime() + CHAT_OPEN_DAYS.singleSession * DAY_MS),
    );
  });

  it("goes read-only at 14 days and is deleted at 180", async () => {
    db.consultations = [consultation(14)];
    expect((await stateOf(pairRow())).frozen).toBe("DORMANT");
    db.consultations = [consultation(180)];
    const purged = await stateOf(pairRow());
    expect(purged.exists).toBe(false);
    expect(purged.purgeAt).toEqual(NOW);
  });

  it("keeps the longer window while a one-off booking has no session yet", async () => {
    const waiting = (requestedDaysAgo: number) => {
      const booking = consultation(requestedDaysAgo - 1);
      return {
        ...booking,
        appointment: { ...booking.appointment, occurrences: [] },
      };
    };
    db.consultations = [waiting(29)];
    expect((await stateOf(pairRow())).frozen).toBeNull();
    db.consultations = [waiting(30)];
    expect((await stateOf(pairRow())).frozen).toBe("DORMANT");
  });

  it("keeps a paid mentorship open until its plan ends, plus 30 days", async () => {
    db.mentorships = [
      {
        status: "APPROVED",
        requestedById: "lp-b",
        requestedAt: daysAgo(90),
        planEndsAt: daysAgo(5),
        schedulingPeriodStartsAt: daysAgo(90),
        schedulingTimezone: "Asia/Kolkata",
        mentorshipPlan: {
          expertProfileId: "ep-a",
          organizationId: null,
          durationInMonths: 3,
        },
        appointment: {
          organizationId: null,
          occurrences: [{ endsAt: daysAgo(60) }],
        },
      },
    ];
    const state = await stateOf(pairRow());
    expect(state.frozen).toBeNull();
    expect(state.lastSessionEndsAt).toEqual(daysAgo(5));
  });

  it.each([
    ["a mentorship", "mentorships", mentorship],
    ["a webinar seat", "dmWebinars", seatedWebinar],
  ] as const)(
    "stays open up to 30 days after %s",
    async (_label, table, booking) => {
      db[table] = [booking(29)];
      const open = await stateOf(pairRow());
      expect(open.frozen).toBeNull();
      expect(open.nextDueAt).toEqual(new Date(NOW.getTime() + DAY_MS));
      db[table] = [booking(30)];
      expect((await stateOf(pairRow())).frozen).toBe("DORMANT");
    },
  );

  it("closes at the latest closing date, not the last session under the longest window", async () => {
    // The mentorship closed on day 30; the later one-off session keeps it open to its own day 14.
    db.mentorships = [mentorship(40)];
    db.consultations = [consultation(13)];
    expect((await stateOf(pairRow())).frozen).toBeNull();
    db.consultations = [consultation(14)];
    const closed = await stateOf(pairRow());
    expect(closed.frozen).toBe("DORMANT");
    expect(closed.lastSessionEndsAt).toEqual(daysAgo(14));

    // And the other way round: an older mentorship outlasts a newer one-off session.
    db.mentorships = [mentorship(29)];
    db.consultations = [consultation(20)];
    expect((await stateOf(pairRow())).frozen).toBeNull();
  });

  it("reopens at once for a new booking", async () => {
    db.consultations = [consultation(100)];
    expect((await stateOf(pairRow())).frozen).toBe("DORMANT");
    db.consultations = [consultation(100), consultation(-3)];
    expect((await stateOf(pairRow())).frozen).toBeNull();
  });

  it("removes both people when no booking stands in its scope", async () => {
    db.consultations = [consultation(2, ORG)];
    const personal = await stateOf(pairRow(null));
    expect(personal.required.size).toBe(0);
    expect(personal.exists).toBe(false);
  });

  it("an erased side reads MEMBER_ERASED and the other person may only stay", async () => {
    db.consultations = [consultation(2)];
    db.erased = [LEARNER];
    const state = await stateOf(pairRow());
    expect(state.frozen).toBe("MEMBER_ERASED");
    expect(state.required.size).toBe(0);
    expect([...state.permitted]).toEqual([EXPERT]);
  });

  it("an organisation DM goes read-only on deactivation and a personal booking does not reopen it", async () => {
    db.consultations = [consultation(2, ORG), consultation(1, null)];
    db.orgs = [{ id: ORG, status: "DEACTIVATED", deletedAt: null }];
    const org = await stateOf(pairRow(ORG));
    expect(org.frozen).toBe("ORG_DEACTIVATED");
    expect(org.lastSessionEndsAt).toEqual(daysAgo(2));
    expect((await stateOf(pairRow(null))).frozen).toBeNull();
  });

  it("a person who left the organisation loses its direct messages", async () => {
    db.consultations = [consultation(2, ORG)];
    db.orgs = [{ id: ORG, status: "ACTIVE", deletedAt: null }];
    db.departures = [{ organizationId: ORG, userId: LEARNER }];
    const state = await stateOf(pairRow(ORG));
    expect([...state.required.keys()]).toEqual([EXPERT]);
    expect(state.exists).toBe(false);
  });
});

function webinarEvent(extra: Record<string, unknown> = {}) {
  return {
    id: "w1",
    status: "SCHEDULED",
    deletedAt: null,
    webinarPlan: {
      title: "Plan",
      organizationId: null,
      expertProfile: { userId: EXPERT, deletedAt: null },
      collaborators: [
        { role: "CO_HOST", expertProfile: { userId: "co-host" } },
        { role: "GUEST_SPEAKER", expertProfile: { userId: "speaker" } },
      ],
    },
    appointment: {
      id: "appt-1",
      deletedAt: null,
      organizationId: null,
      occurrences: [{ endsAt: daysAgo(6) }],
      _count: { occurrences: 1 },
      participants: [{ userId: LEARNER }],
    },
    ...extra,
  };
}

describe("an event chat", () => {
  const eventRow = () => row("EVENT", { webinarId: "w1" });

  it("requires the host and co-host as moderators, other crew and paid seats as members", async () => {
    db.events = [webinarEvent()];
    const state = await stateOf(eventRow());
    expect(Object.fromEntries(state.required)).toEqual({
      [EXPERT]: "moderator",
      "co-host": "moderator",
      speaker: "member",
      [LEARNER]: "member",
    });
    expect(state.frozen).toBeNull();
    expect(state.custom).toMatchObject({ name: "Plan", webinar_id: "w1" });
  });

  it("goes read-only 7 days after its last session", async () => {
    db.events = [
      webinarEvent({
        appointment: {
          ...webinarEvent().appointment,
          occurrences: [{ endsAt: daysAgo(7) }],
        },
      }),
    ];
    expect((await stateOf(eventRow())).frozen).toBe("DORMANT");
  });

  it("drops an erased paid seat and stays open for everyone else", async () => {
    db.events = [webinarEvent()];
    db.erased = [LEARNER];
    const state = await stateOf(eventRow());
    expect(state.required.has(LEARNER)).toBe(false);
    expect(state.permitted.has(LEARNER)).toBe(false);
    expect(state.frozen).toBeNull();
  });

  it("a cancelled event stays read-only, and maintenance outranks it", async () => {
    db.events = [webinarEvent({ status: "CANCELLED" })];
    expect((await stateOf(eventRow())).frozen).toBe("EVENT_CANCELLED");
    db.maintenance = ["appt-1"];
    expect((await stateOf(eventRow())).frozen).toBe("MAINTENANCE");
  });
});

describe("a plan's team chat", () => {
  const MANAGER = "00000000-0000-7000-8000-0000000000d1";
  const teamRow = () =>
    row("PLAN_TEAM", {
      webinarPlanId: "p1",
      streamChannelId: "collab-webinar-p1",
    });

  it("keeps a removed co-host who is still an organisation manager, by the operator rule", async () => {
    db.plans = [
      {
        id: "p1",
        title: "Plan",
        organizationId: ORG,
        expertProfile: { userId: EXPERT, deletedAt: null },
        collaborators: [],
        webinars: [{ appointment: { occurrences: [{ endsAt: daysAgo(1) }] } }],
      },
    ];
    db.orgs = [{ id: ORG, status: "ACTIVE", deletedAt: null }];
    db.operators = [{ organizationId: ORG, userId: MANAGER }];
    const state = await stateOf(teamRow());
    expect(state.required.has(MANAGER)).toBe(false);
    expect(state.permitted.has(MANAGER)).toBe(true);
    expect(state.custom).toMatchObject({
      is_collaborator_channel: true,
      webinar_plan_id: "p1",
    });
  });

  it("drops an erased collaborator and stays open for everyone else", async () => {
    db.plans = [
      {
        id: "p1",
        title: "Plan",
        organizationId: null,
        expertProfile: { userId: EXPERT, deletedAt: null },
        collaborators: [{ expertProfile: { userId: LEARNER } }],
        webinars: [{ appointment: { occurrences: [{ endsAt: daysAgo(1) }] } }],
      },
    ];
    db.erased = [LEARNER];
    const state = await stateOf(teamRow());
    expect(state.required.has(LEARNER)).toBe(false);
    expect(state.required.get(EXPERT)).toBe("moderator");
    expect(state.frozen).toBeNull();
  });

  it("reopens when the plan schedules a new session", async () => {
    db.plans = [
      {
        id: "p1",
        title: "Plan",
        organizationId: null,
        expertProfile: { userId: EXPERT, deletedAt: null },
        collaborators: [{ expertProfile: { userId: "co-host" } }],
        webinars: [
          { appointment: { occurrences: [{ endsAt: daysAgo(40) }] } },
          {
            appointment: {
              occurrences: [{ endsAt: new Date(NOW.getTime() + DAY_MS) }],
            },
          },
        ],
      },
    ];
    expect((await stateOf(teamRow())).frozen).toBeNull();
  });
});
