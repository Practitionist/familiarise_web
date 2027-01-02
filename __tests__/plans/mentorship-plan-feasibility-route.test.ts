/**
 * @vitest-environment node
 */

/**
 * The buyer's feasibility read: counts only, signed-in only, and the same
 * start and room checkout enforces (`judgePlanStart`, pinned in `__tests__/booking/plan-start.test.ts`).
 */
import { beforeEach, describe, expect, it, vi, type Mock } from "vitest";
vi.mock("../../lib/auth-server", () => ({ getSession: vi.fn() }));
vi.mock("../../lib/rate-limit", () => ({
  applyRateLimit: vi.fn(async () => null),
  checkoutContextLimiter: {},
}));
vi.mock("@sentry/nextjs", () => ({ captureException: vi.fn() }));
vi.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: {
    mentorshipPlan: { findUnique: vi.fn() },
    learnerProfile: { findUnique: vi.fn() },
    mentorship: { findUnique: vi.fn(), findMany: vi.fn() },
  },
}));
const mockPlanBuyBlockedFor = vi.hoisted(() => vi.fn(async () => false));
vi.mock("../../lib/booking/plan-demand", async () => ({
  ...(await vi.importActual<typeof import("../../lib/booking/plan-demand")>(
    "../../lib/booking/plan-demand",
  )),
  planBuyBlockedFor: (...a: unknown[]) => mockPlanBuyBlockedFor(...(a as [])),
}));
vi.mock("../../lib/booking/plan-start", () => ({ judgePlanStart: vi.fn() }));

const tellExpert = vi.hoisted(() => vi.fn());
vi.mock("../../lib/booking/no-free-time-notice", () => ({
  tellExpertNoFreeTime: tellExpert,
}));

import { NextRequest } from "next/server";
import prisma from "@/lib/prisma";
import { getSession } from "@/lib/auth-server";
import { judgePlanStart } from "@/lib/booking/plan-start";
import { GET } from "@/app/api/plans/mentorships/[mentorshipPlanId]/feasibility/route";

const db = prisma as unknown as {
  mentorshipPlan: { findUnique: Mock };
  learnerProfile: { findUnique: Mock };
  mentorship: { findUnique: Mock; findMany: Mock };
};

const PLAN_ID = "0190f5d2-7c1a-7b3e-9a4f-2d6c8e1b5a71";
/** A live plan of this offering the viewer holds, in the read's own select shape: 3 a week for a month. */
const ownPlan = (
  id: string,
  over: { payments?: { id: string }[]; occurrences?: object[] } = {},
) => ({
  id,
  sessionsTotal: 12,
  sessionsPerWeek: 3,
  sessionsRefunded: 0,
  schedulingPeriodStartsAt: new Date(),
  schedulingTimezone: "Asia/Kolkata",
  planEndsAt: null,
  mentorshipPlan: {
    totalSessions: 12,
    sessionsPerWeek: 3,
    durationInMonths: 1,
  },
  appointment: { payments: [], occurrences: [], ...over },
});

const read = (qs = "", planId = PLAN_ID) =>
  GET(
    new NextRequest(
      `http://localhost/api/plans/mentorships/plan-1/feasibility${qs}`,
    ),
    { params: Promise.resolve({ mentorshipPlanId: planId }) },
  );

const judge = judgePlanStart as Mock;
/** Of the first four weeks' 12 sessions, `fits` can get a time. */
const roomFor = (fits: number, movedToMs: number | null = null) => ({
  movedToMs,
  noFreeTime: null as "AT_ALL" | "FROM_START" | null,
  room: { fits, needed: 12, weeks: 4 },
});

beforeEach(() => {
  vi.clearAllMocks();
  (getSession as Mock).mockResolvedValue({ user: { id: "buyer" } });
  db.mentorship.findMany.mockResolvedValue([]);
  judge.mockResolvedValue(roomFor(12));
  // The route's select: a published public plan of a verified expert.
  db.mentorshipPlan.findUnique.mockResolvedValue({
    status: "PUBLISHED",
    visibility: "PUBLIC",
    organizationId: null,
    archivedAt: null,
    expertProfileId: "profile-1",
    sessionsPerWeek: 3,
    sessionDurationInHours: 1,
    durationInMonths: 1,
    durationInWeeks: null,
    expertProfile: {
      verificationStatus: "VERIFIED",
      deletedAt: null,
      user: { timezone: "Asia/Kolkata" },
    },
  });
});

it("refuses an anonymous caller", async () => {
  (getSession as Mock).mockResolvedValue(null);
  expect((await read()).status).toBe(401);
});

it("answers with the count and the start checkout will judge, for the start asked about", async () => {
  judge.mockResolvedValue(roomFor(10));
  const startsAt = new Date(Date.now() + 86_400_000).toISOString();
  const res = await read(`?startsAt=${startsAt}`);
  expect(res.status).toBe(200);
  expect(await res.json()).toEqual({
    fits: 10,
    needed: 12,
    weeks: 4,
    nextStartsAt: null,
    noFreeTime: null,
    fullyBooked: false,
    alreadyHeld: null,
    zone: "Asia/Kolkata",
    renewalStartsAt: null,
  });
  expect(judge).toHaveBeenCalledWith(
    expect.anything(),
    expect.objectContaining({
      expertProfileId: "profile-1",
      zone: "Asia/Kolkata",
      startMs: Date.parse(startsAt),
      plan: expect.objectContaining({
        sessionsPerWeek: 3,
        sessionDurationInHours: 1,
        durationInMonths: 1,
        durationInWeeks: null,
      }),
    }),
    expect.any(Date),
  );

  const later = Date.now() + 8 * 86_400_000;
  judge.mockResolvedValue(roomFor(12, later));
  expect(await (await read()).json()).toMatchObject({
    fits: 12,
    nextStartsAt: new Date(later).toISOString(),
  });
});

it("tells the buyer when the plan is not sold for want of any free time, never for a renewal they cannot make", async () => {
  const startsAt = "2027-03-01T18:30:00.000Z";
  judge.mockResolvedValue({ ...roomFor(0), noFreeTime: "AT_ALL" });
  expect((await (await read()).json()).noFreeTime).toBe(
    "This expert has no free time in the next 90 days. You can buy this plan once they open more hours.",
  );
  db.mentorship.findUnique.mockResolvedValue(null);
  expect(
    (await (await read(`?renewsMentorshipId=${PLAN_ID}`)).json()).noFreeTime,
  ).toBeNull();
  judge.mockResolvedValue({ ...roomFor(0), noFreeTime: "FROM_START" });
  vi.spyOn(Date, "now").mockReturnValue(Date.parse("2027-01-01T00:00:00Z"));
  expect((await (await read(`?startsAt=${startsAt}`)).json()).noFreeTime).toBe(
    "This expert has no free time for a plan that starts on 2 March or later. Pick an earlier start date.",
  );
  vi.mocked(Date.now).mockRestore();
});

it.each([
  ["no start in reach has free time", "AT_ALL", {}, 1],
  ["only an earlier start has", "FROM_START", {}, 0],
  ["the client limit turns the buyer away first", "AT_ALL", { full: true }, 0],
  ["the buyer already has the plan", "AT_ALL", { held: true }, 0],
] as const)(
  "tells the expert only what turned the buyer away: %s",
  async (_when, noFreeTime, viewer, times) => {
    judge.mockResolvedValue({ ...roomFor(0), noFreeTime });
    if ("full" in viewer) mockPlanBuyBlockedFor.mockResolvedValueOnce(true);
    if ("held" in viewer) {
      db.mentorship.findMany.mockResolvedValue([
        ownPlan("held", { payments: [{ id: "pay-1" }] }),
      ]);
    }
    expect((await read()).status).toBe(200);
    expect(tellExpert).toHaveBeenCalledTimes(times);
    if (times > 0) {
      expect(tellExpert).toHaveBeenCalledWith(PLAN_ID, { id: "buyer" });
    }
  },
);

it("judges a start already past from now, as checkout does", async () => {
  const before = Date.now();
  await read(`?startsAt=${new Date(before - 3_600_000).toISOString()}`);
  expect(judge.mock.calls[0][1].startMs).toBeGreaterThanOrEqual(before);
});

it("tells a buyer the expert's plan-client limit turns them away, before they pay", async () => {
  mockPlanBuyBlockedFor.mockResolvedValueOnce(true);
  const body = await (await read()).json();
  expect(body.fullyBooked).toBe(true);
  expect(mockPlanBuyBlockedFor).toHaveBeenCalledWith(
    expect.anything(),
    "profile-1",
    "buyer",
  );
});

describe("the viewer's own plans of this offering", () => {
  const demandIds = () => judge.mock.calls[0][1].excludeMentorshipIds;

  it("an unpaid hold never counts against them and leaves the page payable", async () => {
    db.mentorship.findMany.mockResolvedValue([ownPlan("sub-open")]);
    const body = await (await read()).json();
    expect(demandIds()).toEqual(["sub-open"]);
    expect(body.alreadyHeld).toBeNull();
    // Only this offering's live plans of this viewer; another plan with the expert still counts.
    expect(db.mentorship.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          mentorshipPlanId: PLAN_ID,
          requestedBy: { userId: "buyer" },
          deletedAt: null,
          status: { in: ["PENDING", "APPROVED"] },
        }),
      }),
    );
  });

  it("a paid plan with sessions left answers with checkout's own refusal", async () => {
    db.mentorship.findMany.mockResolvedValue([
      ownPlan("sub-paid", { payments: [{ id: "pay-1" }] }),
    ]);
    const body = await (await read()).json();
    expect(demandIds()).toEqual(["sub-paid"]);
    expect(body.alreadyHeld).toBe(
      "You already have this plan with 12 sessions left to schedule. Your expert schedules them, and you can buy it again once they are all scheduled.",
    );
  });

  it("the plan being renewed is not one they already hold", async () => {
    const renewed = "0190f5d2-7c1a-7b3e-9a4f-2d6c8e1b5a70";
    db.mentorship.findMany.mockResolvedValue([
      ownPlan(renewed, { payments: [{ id: "pay-1" }] }),
    ]);
    const body = await (await read(`?renewsMentorshipId=${renewed}`)).json();
    expect(body.alreadyHeld).toBeNull();
  });
});

it("answers a plan id that is not an id with a 400, before any read", async () => {
  expect((await read("", "undefined")).status).toBe(400);
  expect(db.mentorshipPlan.findUnique).not.toHaveBeenCalled();
});

it("rejects a malformed start", async () => {
  expect((await read("?startsAt=tomorrow")).status).toBe(400);
});

describe("a renewal's start", () => {
  const PRIOR_ID = "0190f5d2-7c1a-7b3e-9a4f-2d6c8e1b5a70";
  const DAY_MS = 86_400_000;
  const prior = (overrides: Record<string, unknown> = {}) => ({
    planEndsAt: new Date(Date.now() + 40 * DAY_MS),
    schedulingPeriodStartsAt: new Date(Date.now() - 50 * DAY_MS),
    schedulingTimezone: "Asia/Kolkata",
    mentorshipPlan: { durationInMonths: 3 },
    status: "APPROVED",
    deletedAt: null,
    requestedById: "learner-1",
    mentorshipPlanId: PLAN_ID,
    ...overrides,
  });

  beforeEach(() => {
    db.learnerProfile.findUnique.mockResolvedValue({ id: "learner-1" });
  });

  it("is the end of the buyer's own renewed plan", async () => {
    const owned = prior();
    db.mentorship.findUnique.mockResolvedValue(owned);
    const body = await (await read(`?renewsMentorshipId=${PRIOR_ID}`)).json();
    expect(body.renewalStartsAt).toBe(owned.planEndsAt.toISOString());
    expect(db.mentorship.findUnique).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: PRIOR_ID } }),
    );
  });

  it.each([
    ["someone else owns", { requestedById: "learner-2" }],
    ["is on another plan", { mentorshipPlanId: "plan-2" }],
    ["has not run yet", { status: "PENDING" }],
    ["was deleted", { deletedAt: new Date() }],
  ])("answers like no renewal for a mentorship that %s", async (_why, over) => {
    db.mentorship.findUnique.mockResolvedValue(prior(over));
    const body = await (await read(`?renewsMentorshipId=${PRIOR_ID}`)).json();
    expect(body.renewalStartsAt).toBeNull();
  });

  it("answers like no renewal once the mentorship has a live renewal, which checkout refuses", async () => {
    db.mentorship.findUnique.mockResolvedValue(
      prior({
        renewal: { id: "sub-paid", status: "APPROVED", deletedAt: null },
      }),
    );
    db.mentorship.findMany.mockResolvedValue([
      ownPlan("sub-paid", { payments: [{ id: "pay-1" }] }),
    ]);
    const body = await (await read(`?renewsMentorshipId=${PRIOR_ID}`)).json();
    expect(body.renewalStartsAt).toBeNull();
  });

  it("is still judged while the buyer's own unpaid renewal is open", async () => {
    const owned = prior({
      renewal: { id: "sub-open", status: "PENDING", deletedAt: null },
    });
    db.mentorship.findUnique.mockResolvedValue(owned);
    db.mentorship.findMany.mockResolvedValue([ownPlan("sub-open")]);
    const body = await (await read(`?renewsMentorshipId=${PRIOR_ID}`)).json();
    expect(body.renewalStartsAt).toBe(owned.planEndsAt.toISOString());
  });

  it("still starts after the plan when its only renewal was cancelled", async () => {
    const owned = prior({ renewal: { status: "CANCELLED", deletedAt: null } });
    db.mentorship.findUnique.mockResolvedValue(owned);
    const body = await (await read(`?renewsMentorshipId=${PRIOR_ID}`)).json();
    expect(body.renewalStartsAt).toBe(owned.planEndsAt.toISOString());
  });

  it("judges the renewal's own weeks, with the plan it renews left out of the demand, as checkout does", async () => {
    const owned = prior();
    db.mentorship.findUnique.mockResolvedValue(owned);
    db.mentorship.findMany.mockResolvedValue([ownPlan(PRIOR_ID)]);
    await read(`?renewsMentorshipId=${PRIOR_ID}`);
    expect(judge).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        startMs: owned.planEndsAt.getTime(),
        excludeMentorshipIds: [PRIOR_ID],
      }),
      expect.any(Date),
    );
  });

  it("rejects a renewal id that is not a uuid", async () => {
    expect((await read("?renewsMentorshipId=abc")).status).toBe(400);
  });
});
