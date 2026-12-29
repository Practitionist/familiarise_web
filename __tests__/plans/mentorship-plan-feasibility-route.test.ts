/**
 * @vitest-environment node
 */

/**
 * The buyer's feasibility read: counts only, signed-in only, and the same
 * first-week rule checkout enforces.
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
vi.mock("../../lib/booking/feasibility", async () => {
  const actual = await vi.importActual<
    typeof import("../../lib/booking/feasibility")
  >("../../lib/booking/feasibility");
  return { ...actual, assessExpertFeasibility: vi.fn() };
});

import { NextRequest } from "next/server";
import prisma from "@/lib/prisma";
import { getSession } from "@/lib/auth-server";
import { assessExpertFeasibility } from "@/lib/booking/feasibility";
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

const week = (placeable: number) => ({
  weekStartMs: 0,
  publishedCapacity: 3,
  placeable,
});

beforeEach(() => {
  vi.clearAllMocks();
  (getSession as Mock).mockResolvedValue({ user: { id: "buyer" } });
  db.mentorship.findMany.mockResolvedValue([]);
  // The route's select: a published public plan of a verified expert.
  db.mentorshipPlan.findUnique.mockResolvedValue({
    status: "PUBLISHED",
    visibility: "PUBLIC",
    organizationId: null,
    archivedAt: null,
    expertProfileId: "profile-1",
    sessionsPerWeek: 3,
    sessionDurationInHours: 1,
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

it("tells the buyer about thin weeks, counting today's bookings", async () => {
  (assessExpertFeasibility as Mock).mockResolvedValue({
    verdict: "tight",
    weeks: [week(3), week(1), week(3), week(3)],
    longestWindowMinutes: 120,
    bestWeekPublishedSessions: 3,
    reasons: [{ code: "WEEKS_SHORT", message: "x" }],
  });
  const res = await read("?startsAt=2026-11-16T00:00:00.000Z");
  expect(res.status).toBe(200);
  expect(await res.json()).toEqual({
    fits: 10,
    needed: 12,
    weeks: 4,
    nextStartsAt: null,
    fullyBooked: false,
    alreadyHeld: null,
    zone: "Asia/Kolkata",
    renewalStartsAt: null,
  });
  expect(assessExpertFeasibility).toHaveBeenCalledWith(
    expect.anything(),
    expect.objectContaining({
      expertProfileId: "profile-1",
      zone: "Asia/Kolkata",
      sessionMinutes: 60,
      perDayCap: 1,
      countBookings: true,
      weeks: 4,
    }),
  );
});

it("offers the first later week with room only when the chosen one has none, never to a renewal", async () => {
  vi.spyOn(Date, "now").mockReturnValue(Date.parse("2026-11-01T00:00:00Z"));
  const at = (day: number) => Date.now() + day * 86_400_000;
  (assessExpertFeasibility as Mock).mockResolvedValue({
    verdict: "tight",
    weeks: [0, 0, 1, 3].map((placeable, i) => ({
      ...week(placeable),
      weekStartMs: at(1 + i * 7),
    })),
    longestWindowMinutes: 120,
    bestWeekPublishedSessions: 3,
    reasons: [],
  });
  const next = async (qs?: string) =>
    (await (await read(qs)).json()).nextStartsAt;
  expect(await next()).toBe(new Date(at(15)).toISOString());
  // Checkout refuses a start past its horizon, so none is offered.
  (assessExpertFeasibility as Mock).mockResolvedValueOnce({
    weeks: [week(0), { ...week(3), weekStartMs: at(91) }],
  });
  expect(await next()).toBeNull();
  db.mentorship.findUnique.mockResolvedValue(null);
  expect(await next(`?renewsMentorshipId=${PLAN_ID}`)).toBeNull();
  vi.mocked(Date.now).mockRestore();
});

it("looks past a short plan for a start, only when none of its own weeks has room", async () => {
  vi.spyOn(Date, "now").mockReturnValue(Date.parse("2026-11-01T00:00:00Z"));
  const at = (day: number) => Date.now() + day * 86_400_000;
  const weeks = (...rooms: number[]) => ({
    weeks: rooms.map((n, i) => ({ ...week(n), weekStartMs: at(i * 7) })),
  });
  (assessExpertFeasibility as Mock)
    .mockResolvedValueOnce(weeks(0, 0))
    .mockResolvedValueOnce(weeks(0, 0, 0, 2))
    .mockResolvedValueOnce(weeks(2));
  const body = await (await read()).json();
  // The count stays the plan's own weeks; only the start comes from the wider read.
  expect(body).toMatchObject({
    fits: 0,
    weeks: 2,
    nextStartsAt: new Date(at(21)).toISOString(),
  });
  expect((assessExpertFeasibility as Mock).mock.calls[1][1].weeks).toBe(13);

  (assessExpertFeasibility as Mock).mockClear();
  (assessExpertFeasibility as Mock).mockResolvedValueOnce(weeks(1, 0));
  expect((await (await read()).json()).nextStartsAt).toBeNull();
  expect(assessExpertFeasibility).toHaveBeenCalledTimes(1);
  vi.mocked(Date.now).mockRestore();
});

it("offers a later week only when a plan started there has room in it", async () => {
  vi.spyOn(Date, "now").mockReturnValue(Date.parse("2026-11-01T00:00:00Z"));
  const at = (day: number) => Date.now() + day * 86_400_000;
  const weeks = (...rooms: number[]) => ({
    weeks: rooms.map((n, i) => ({ ...week(n), weekStartMs: at(i * 7) })),
  });
  const assess = assessExpertFeasibility as Mock;
  // Read from now, other plans' sessions use up weeks 1 and 2; read from week 3, they need that one too.
  assess
    .mockResolvedValueOnce(weeks(0, 0, 1, 1))
    .mockResolvedValueOnce(weeks(0))
    .mockResolvedValueOnce(weeks(1));
  expect((await (await read()).json()).nextStartsAt).toBe(
    new Date(at(21)).toISOString(),
  );
  expect(assess.mock.calls.slice(1).map(([, q]) => q)).toEqual([
    expect.objectContaining({ notBeforeMs: at(14), weeks: 1 }),
    expect.objectContaining({ notBeforeMs: at(21), weeks: 1 }),
  ]);

  assess
    .mockResolvedValueOnce(weeks(0, 0, 0, 1))
    .mockResolvedValueOnce(weeks(0));
  expect((await (await read()).json()).nextStartsAt).toBeNull();
  vi.mocked(Date.now).mockRestore();
});

it("checks only the weeks a short plan runs", async () => {
  const plan = await db.mentorshipPlan.findUnique();
  db.mentorshipPlan.findUnique.mockResolvedValue({
    ...plan,
    durationInWeeks: 2,
  });
  (assessExpertFeasibility as Mock).mockResolvedValue({
    verdict: "ok",
    weeks: [week(3), week(3)],
    longestWindowMinutes: 120,
    bestWeekPublishedSessions: 3,
    reasons: [],
  });
  await read();
  expect(assessExpertFeasibility).toHaveBeenCalledWith(
    expect.anything(),
    expect.objectContaining({ weeks: 2 }),
  );
});

it("tells a buyer the expert's plan-client limit turns them away, before they pay", async () => {
  (assessExpertFeasibility as Mock).mockResolvedValue({
    verdict: "ok",
    weeks: [week(3), week(3), week(3), week(3)],
    longestWindowMinutes: 240,
    bestWeekPublishedSessions: 5,
    reasons: [],
  });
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
  const demandIds = () =>
    (assessExpertFeasibility as Mock).mock.calls[0][1].planDemand
      .excludeMentorshipIds;

  beforeEach(() => {
    (assessExpertFeasibility as Mock).mockResolvedValue({
      verdict: "tight",
      weeks: [week(0), week(3), week(3), week(3)],
      longestWindowMinutes: 240,
      bestWeekPublishedSessions: 3,
      reasons: [{ code: "WEEKS_SHORT", message: "x" }],
    });
  });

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
    (assessExpertFeasibility as Mock).mockResolvedValue({
      verdict: "ok",
      weeks: [week(3), week(3), week(3), week(3)],
      longestWindowMinutes: 240,
      bestWeekPublishedSessions: 5,
      reasons: [],
    });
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
    expect(assessExpertFeasibility).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        notBeforeMs: owned.planEndsAt.getTime(),
        planDemand: { excludeMentorshipIds: [PRIOR_ID] },
      }),
    );
  });

  it("rejects a renewal id that is not a uuid", async () => {
    expect((await read("?renewsMentorshipId=abc")).status).toBe(400);
  });
});
