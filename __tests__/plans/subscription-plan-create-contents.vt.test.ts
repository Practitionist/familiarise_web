/**
 * @vitest-environment node
 */

/**
 * POST /api/plans/subscriptions reads the roadmap (`mentorshipContents`) from
 * the request body, which the plan schema does not carry, and creates the plan
 * with each item's hours defaulted to one.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
const mockGetSession = vi.hoisted(() => vi.fn());
const mockCreate = vi.hoisted(() => vi.fn());
vi.mock("@/lib/auth-server", () => ({
  getSession: (...a: unknown[]) => mockGetSession(...a),
}));
vi.mock("@/lib/prisma", () => ({
  __esModule: true,
  default: {
    expertProfile: {
      findFirst: vi.fn(async function () {
        return { id: "cp-1" };
      }),
    },
    mentorshipPlan: { create: (...a: unknown[]) => mockCreate(...a) },
  },
}));
vi.mock("@/lib/booking/feasibility", () => ({
  planPublishFeasibility: vi.fn(async function () {
    return {
      refusal: null,
      warnings: [],
    };
  }),
}));
vi.mock("@/lib/topics", () => ({
  findOrCreateTopics: vi.fn(async () => []),
  transformTopicsToStrings: (plan: unknown) => plan,
}));
vi.mock("@/lib/trials/pricing-config", () => ({
  getMinTrialPriceInPaise: vi.fn(async () => 0),
}));
vi.mock("@/lib/api/plans/plan-edit-guard", () => ({
  assertSubscriptionPlanFloor: vi.fn(),
  planEditRefusal: vi.fn(() => null),
}));
vi.mock("next/cache", () => ({
  revalidateTag: vi.fn(),
  revalidatePath: vi.fn(),
}));
vi.mock("@sentry/nextjs", () => ({ captureException: vi.fn() }));
vi.mock(
  "@/utils/contentValidation",
  async () =>
    await vi.importActual<
      typeof import("../fixtures/content-validation-stub.vt")
    >("../fixtures/content-validation-stub.vt"),
);

import { NextRequest } from "next/server";
import { POST } from "@/app/api/plans/subscriptions/route";

/** A plan body the real schema accepts, with a roadmap of two sessions. */
const PLAN = {
  expertProfileId: "cp-1",
  title: "Career mentorship",
  description: "Twelve weeks of weekly calls on your next career move.",
  durationInMonths: 3,
  pricePaise: 500_000,
  priceCurrency: "INR",
  sessionsPerWeek: 1,
  language: "English",
  level: "BEGINNER",
  learningOutcomes: ["A plan for the next role"],
  topics: ["Career"],
  mentorshipContents: [
    {
      title: "Week one",
      description: "Set the goal for the term",
      order: 1,
      hoursAllotted: 1,
    },
    {
      title: "Week two",
      description: "Map the market and the gaps",
      order: 2,
      hoursAllotted: 2,
    },
  ],
};

const post = (body: unknown) =>
  POST(
    new NextRequest("http://localhost/api/plans/subscriptions", {
      method: "POST",
      body: JSON.stringify(body),
    }),
  );

beforeEach(() => {
  vi.clearAllMocks();
  mockGetSession.mockResolvedValue({ user: { id: "u1" } });
  mockCreate.mockResolvedValue({ id: "plan-1" });
});

describe("POST /api/plans/subscriptions", () => {
  it("creates the plan with the roadmap of the body", async () => {
    const res = await post(PLAN);

    expect(res.status).toBe(201);
    const data = mockCreate.mock.calls[0][0].data;
    expect(data.expertProfile).toEqual({ connect: { id: "cp-1" } });
    expect(
      data.mentorshipContents.create.map(
        (c: { title: string; hoursAllotted: number }) => [
          c.title,
          c.hoursAllotted,
        ],
      ),
    ).toEqual([
      ["Week one", 1],
      ["Week two", 2],
    ]);
  });

  it("creates the plan with no roadmap when the body carries none", async () => {
    const res = await post({ ...PLAN, mentorshipContents: [] });

    expect(res.status).toBe(201);
    expect(mockCreate.mock.calls[0][0].data.mentorshipContents).toBeUndefined();
  });

  it("refuses a roadmap item that names no hours before anything is created", async () => {
    const res = await post({
      ...PLAN,
      mentorshipContents: [
        {
          title: "Week one",
          description: "Set the goal for the term",
          order: 1,
        },
      ],
    });

    expect(res.status).toBe(400);
    expect(mockCreate).not.toHaveBeenCalled();
  });
});
