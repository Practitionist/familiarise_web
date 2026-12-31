/**
 * @vitest-environment node
 */

/**
 * The mentorship plan PUT spares what clients already bought: it stamps the
 * sold rows' terms from the plan BEFORE it changes the plan, answers with how
 * many active clients keep their terms, and refuses to switch a sold plan
 * between months and weeks.
 */
import { beforeEach, expect, it, vi, type Mock } from "vitest";
const order: string[] = vi.hoisted(() => []);
const sold = vi.hoisted(() => ({ count: 3 }));
const guard = vi.hoisted(() => ({ count: 1 }));
const tx = vi.hoisted(() => ({
  mentorshipContent: {
    deleteMany: vi.fn(async function () {
      return { count: 0 };
    }),
  },
  mentorshipPlan: {
    updateMany: vi.fn(async function () {
      return { count: guard.count };
    }),
    findUnique: vi.fn(async () => {
      order.push("read-plan");
      return {
        sessionsPerWeek: 2,
        sessionDurationInHours: 1,
        totalSessions: 8,
        durationInMonths: 1,
        durationInWeeks: null,
      };
    }),
    update: vi.fn(async () => {
      order.push("update-plan");
      return { id: "plan-1", topics: [] };
    }),
  },
  mentorship: {
    // The unit lock counts buyers inside the edit's transaction.
    count: vi.fn(async () => sold.count),
    findMany: vi.fn(async () => {
      order.push("read-unended");
      return [
        {
          id: "sub-legacy",
          schedulingPeriodStartsAt: new Date("2026-01-31T04:30:00.000Z"),
          schedulingTimezone: "Asia/Kolkata",
        },
      ];
    }),
    updateMany: vi.fn(async (args: { data: Record<string, unknown> }) => {
      order.push(`stamp:${Object.keys(args.data).join(",")}`);
      return { count: 1 };
    }),
  },
}));

vi.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: {
    mentorshipPlan: { findUnique: vi.fn() },
    mentorship: { count: vi.fn() },
    $transaction: vi.fn((cb: (t: unknown) => unknown) => cb(tx)),
  },
}));
vi.mock("../../lib/auth-server", () => ({ getSession: vi.fn() }));
vi.mock("../../lib/booking/feasibility", () => ({
  planPublishFeasibility: vi.fn(async function () {
    return {
      refusal: null,
      warnings: [],
    };
  }),
}));
vi.mock("next/cache", () => ({
  revalidateTag: vi.fn(),
  revalidatePath: vi.fn(),
}));
vi.mock("@sentry/nextjs", () => ({ captureException: vi.fn() }));
vi.mock("../../lib/data/plan-details", () => ({}));
vi.mock("../../lib/topics", () => ({
  findOrCreateTopics: vi.fn(async () => []),
  transformTopicsToStrings: (plan: unknown) => plan,
}));
vi.mock("../../utils/contentValidation", () => ({
  __esModule: true,
  hasDuplicates: () => false,
  containsGibberish: () => false,
  containsProfanity: () => false,
  isProfanityFree: () => true,
  isMeaningfulText: () => true,
  validateSensibleContent: () => true,
  cleanProfanity: (text: string) => text,
}));

import { NextRequest } from "next/server";
import prisma from "@/lib/prisma";
import { getSession } from "@/lib/auth-server";
import { planEndOf } from "@/lib/booking/entitlement";
import { planPublishFeasibility } from "@/lib/booking/feasibility";
import { PUT } from "@/app/api/plans/mentorships/[mentorshipPlanId]/route";

const db = prisma as unknown as {
  mentorshipPlan: { findUnique: Mock };
  mentorship: { count: Mock };
};

const put = (body: unknown) =>
  PUT(
    new NextRequest("http://localhost/api/plans/mentorships/plan-1", {
      method: "PUT",
      body: JSON.stringify(body),
    }),
    { params: Promise.resolve({ mentorshipPlanId: "plan-1" }) },
  );

const monthPlan = {
  id: "plan-1",
  pricePaise: 5_000_000,
  screenShare: "P720",
  sessionsPerWeek: 2,
  sessionDurationInHours: 1,
  totalSessions: 8,
  durationInMonths: 1,
  durationInWeeks: null,
  trialEnabled: false,
  trialPricePaise: 0,
  status: "PUBLISHED",
  expertProfileId: "profile-1",
  expertProfile: { userId: "owner" },
};

beforeEach(() => {
  vi.clearAllMocks();
  order.length = 0;
  (getSession as Mock).mockResolvedValue({ user: { id: "owner" } });
  db.mentorshipPlan.findUnique.mockResolvedValue(monthPlan);
  db.mentorship.count.mockResolvedValue(3);
  sold.count = 3;
  guard.count = 1;
});

it("stamps sold rows (cadence, length, total, end) before the plan changes", async () => {
  const res = await put({ sessionsPerWeek: 5, durationInMonths: 2 });
  expect(res.status).toBe(200);
  expect(order.indexOf("update-plan")).toBeGreaterThan(-1);
  const stamps = order.filter((step) => step.startsWith("stamp:"));
  expect(stamps).toEqual([
    "stamp:planEndsAt",
    "stamp:sessionsPerWeek",
    "stamp:sessionMinutes",
    "stamp:sessionsTotal",
  ]);
  expect(order.lastIndexOf("stamp:sessionsTotal")).toBeLessThan(
    order.indexOf("update-plan"),
  );
  // The end comes from the length sold (1 month), not the edit's 2.
  expect(tx.mentorship.updateMany).toHaveBeenCalledWith({
    where: { id: "sub-legacy", planEndsAt: null },
    data: {
      planEndsAt: planEndOf(
        new Date("2026-01-31T04:30:00.000Z"),
        1,
        "Asia/Kolkata",
      ),
    },
  });
  const body = await res.json();
  expect(body).toMatchObject({
    activeClients: 3,
    notice:
      "3 active clients keep their current terms. Changes apply to new buyers only.",
  });
});

it("refuses to switch a sold months plan to weeks", async () => {
  const res = await put({ durationInWeeks: 26 });
  expect(res.status).toBe(409);
  expect(await res.json()).toMatchObject({ code: "PLAN_LENGTH_UNIT_LOCKED" });
  expect(tx.mentorship.count).toHaveBeenCalled();
  expect(tx.mentorshipPlan.update).not.toHaveBeenCalled();
});

it("lets an unsold months plan move to weeks", async () => {
  db.mentorship.count.mockResolvedValue(0);
  sold.count = 0;
  const res = await put({ durationInWeeks: 26 });
  expect(res.status).toBe(200);
  expect(tx.mentorshipPlan.update).toHaveBeenCalledWith(
    expect.objectContaining({
      data: expect.objectContaining({
        durationInWeeks: 26,
        durationInMonths: 6,
      }),
    }),
  );
});

it("refuses a terms edit the published hours can't deliver, before writing", async () => {
  (planPublishFeasibility as Mock).mockResolvedValueOnce({
    refusal: {
      status: 422,
      body: {
        error: "can't be delivered",
        code: "PLAN_NOT_FEASIBLE",
        reasons: [],
      },
    },
    warnings: [],
  });
  const res = await put({ sessionsPerWeek: 7 });
  expect(res.status).toBe(422);
  expect(await res.json()).toMatchObject({ code: "PLAN_NOT_FEASIBLE" });
  expect(planPublishFeasibility).toHaveBeenCalledWith(
    expect.anything(),
    expect.objectContaining({
      expertProfileId: "profile-1",
      sessionsPerWeek: 7,
      sessionMinutes: 60,
      perDayCap: 1,
      publishing: true,
    }),
  );
  expect(tx.mentorshipPlan.update).not.toHaveBeenCalled();
});

it("never re-polices a published plan on an edit that leaves its terms alone", async () => {
  const res = await put({ title: "A clearer title for the plan" });
  expect(res.status).toBe(200);
  expect(planPublishFeasibility).not.toHaveBeenCalled();
});

it("refuses a pack priced under its minimum in plain words, before any write", async () => {
  db.mentorshipPlan.findUnique.mockResolvedValueOnce({
    ...monthPlan,
    durationInWeeks: 4,
  });
  const res = await put({ pricePaise: 100_000 });
  expect(res.status).toBe(400);
  expect(await res.json()).toEqual({
    error: "A plan of 8 60-minute sessions must be priced at ₹6,394 or more.",
    code: "PLAN_PRICE_BELOW_FLOOR",
  });
  expect(tx.mentorshipPlan.update).not.toHaveBeenCalled();
});

it("holds a month-based plan to the same minimum", async () => {
  const res = await put({ pricePaise: 100_000 });
  expect(res.status).toBe(400);
  expect(tx.mentorshipPlan.update).not.toHaveBeenCalled();
});

it("lets a full-form save that re-sends a short pack's stored price and terms through", async () => {
  db.mentorshipPlan.findUnique.mockResolvedValueOnce({
    ...monthPlan,
    pricePaise: 100_000,
    durationInWeeks: 4,
  });
  const res = await put({
    title: "Renamed sprint",
    pricePaise: 100_000,
    sessionsPerWeek: 2,
    durationInWeeks: 4,
    sessionDurationInHours: 1,
  });
  expect(res.status).toBe(200);
  expect(planPublishFeasibility).not.toHaveBeenCalled();
});

it("answers 409 when the price or terms changed after this edit read them", async () => {
  guard.count = 0;
  const res = await put({ pricePaise: 6_000_000 });
  expect(res.status).toBe(409);
  expect(await res.json()).toMatchObject({ code: "PLAN_CHANGED" });
  expect(tx.mentorshipPlan.update).not.toHaveBeenCalled();
});
