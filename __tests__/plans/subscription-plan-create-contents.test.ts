/**
 * @jest-environment node
 */

/**
 * POST /api/plans/subscriptions reads the roadmap (`mentorshipContents`) from
 * the request body, which the plan schema does not carry, and creates the plan
 * with each item's hours defaulted to one.
 */

const mockGetSession = jest.fn();
const mockCreate = jest.fn();
jest.mock("@/lib/auth-server", () => ({
  getSession: (...a: unknown[]) => mockGetSession(...a),
}));
jest.mock("@/lib/prisma", () => ({
  __esModule: true,
  default: {
    expertProfile: { findFirst: jest.fn(async () => ({ id: "cp-1" })) },
    mentorshipPlan: { create: (...a: unknown[]) => mockCreate(...a) },
  },
}));
jest.mock("@/lib/booking/feasibility", () => ({
  planPublishFeasibility: jest.fn(async () => ({
    refusal: null,
    warnings: [],
  })),
}));
jest.mock("@/lib/topics", () => ({
  findOrCreateTopics: jest.fn(async () => []),
  transformTopicsToStrings: (plan: unknown) => plan,
}));
jest.mock("@/lib/trials/pricing-config", () => ({
  getMinTrialPriceInPaise: jest.fn(async () => 0),
}));
jest.mock("@/lib/api/plans/plan-edit-guard", () => ({
  assertSubscriptionPlanFloor: jest.fn(),
  planEditRefusal: jest.fn(() => null),
}));
jest.mock("@/schemas/plans", () => ({
  SubscriptionPlanBodySchema: {
    safeParse: (data: unknown) => ({
      success: true,
      data: {
        title: "Mentorship",
        description: "d",
        pricePaise: 100_000,
        priceCurrency: "INR",
        sessionsPerWeek: 1,
        durationInMonths: 1,
        topics: [],
        faqs: [],
        ...(data as object),
      },
    }),
  },
}));
jest.mock("@sentry/nextjs", () => ({ captureException: jest.fn() }));

import { NextRequest } from "next/server";
import { POST } from "@/app/api/plans/subscriptions/route";

const post = (body: unknown) =>
  POST(
    new NextRequest("http://localhost/api/plans/subscriptions", {
      method: "POST",
      body: JSON.stringify(body),
    }),
  );

beforeEach(() => {
  jest.clearAllMocks();
  mockGetSession.mockResolvedValue({ user: { id: "u1" } });
  mockCreate.mockResolvedValue({ id: "plan-1" });
});

describe("POST /api/plans/subscriptions", () => {
  it("creates the plan with the roadmap of the body, one hour to an item that names none", async () => {
    const res = await post({
      consultantProfileId: "cp-1",
      mentorshipContents: [
        { title: "Week 1", description: "Start", order: 1 },
        { title: "Week 2", description: "Go", order: 2, hoursAllotted: 2 },
      ],
    });

    expect(res.status).toBe(201);
    const data = mockCreate.mock.calls[0][0].data;
    expect(data.consultantProfile).toEqual({ connect: { id: "cp-1" } });
    expect(
      data.mentorshipContents.create.map(
        (c: { title: string; hoursAllotted: number }) => [
          c.title,
          c.hoursAllotted,
        ],
      ),
    ).toEqual([
      ["Week 1", 1],
      ["Week 2", 2],
    ]);
  });

  it("creates the plan with no roadmap when the body carries none", async () => {
    const res = await post({ consultantProfileId: "cp-1" });

    expect(res.status).toBe(201);
    expect(mockCreate.mock.calls[0][0].data.mentorshipContents).toBeUndefined();
  });
});
