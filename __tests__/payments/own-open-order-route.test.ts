/**
 * @vitest-environment node
 */

// A checkout page's reads about its item refuse a value that is not an id with
// a 400: nothing is looked up and nothing is reported.
import { beforeEach, expect, it, vi } from "vitest";
vi.mock("../../lib/auth-server", () => ({
  getSession: vi.fn(async function () {
    return { user: { id: "buyer" } };
  }),
}));
vi.mock("../../lib/rate-limit", () => ({
  applyRateLimit: vi.fn(async () => null),
  checkoutContextLimiter: {},
}));
vi.mock("../../lib/prisma", () => ({ __esModule: true, default: {} }));
const mockReport = vi.hoisted(() => vi.fn());
vi.mock("../../lib/observability/report", () => ({
  reportSentryError: (...args: unknown[]) => mockReport(...args),
}));
const mockOwnSeat = vi.hoisted(() => vi.fn());
vi.mock("../../lib/data/viewer-seats", () => ({
  ownSeatPaymentId: (...args: unknown[]) => mockOwnSeat(...args),
}));
const mockHolds = vi.hoisted(() =>
  vi.fn(async function (..._args: unknown[]) {
    return {
      paymentId: "pay_own" as string | null,
      creditsPaise: 20_000,
      discountCodeIds: [],
    };
  }),
);
vi.mock("../../lib/payments/checkout/own-open-order", () => ({
  ownOpenOrderHoldsForCheckout: (...args: unknown[]) => mockHolds(...args),
}));
const mockAttribution = vi.hoisted(() => vi.fn());
vi.mock("../../lib/referrals/attribution", () => ({
  resolveCheckoutAttribution: (...args: unknown[]) => mockAttribution(...args),
}));

import { NextRequest } from "next/server";
import { POST } from "@/app/api/checkout/own-open-order/route";
import { GET as referralPricing } from "@/app/api/checkout/referral-pricing/route";
import { createCheckoutData } from "@/schemas/checkout";

const ID = "0196f0a0-0000-7000-8000-000000000001";
const seat = {
  appointmentType: "WEBINAR" as const,
  planId: ID,
  eventId: ID,
  paymentGateway: "RAZORPAY" as const,
};
const ask = (over: object) =>
  POST(
    new NextRequest("http://localhost/api/checkout/own-open-order", {
      method: "POST",
      body: JSON.stringify(createCheckoutData({ ...seat, ...over })),
    }),
  );

beforeEach(() => vi.clearAllMocks());

it("names the item's own open order and the credit it holds", async () => {
  const res = await ask({});
  expect(res.status).toBe(200);
  expect(await res.json()).toEqual({
    paymentId: "pay_own",
    heldCreditsPaise: 20_000,
    currency: "INR",
  });
});

it.each([
  ["WEBINAR", { webinarId: ID }, {}],
  ["CLASS", { classId: ID }, { classSessionsShown: [1] }],
] as const)(
  "names the buyer's own %s seat taken for an organisation the page did not name, holding no credit here",
  async (appointmentType, event, over) => {
    mockHolds.mockResolvedValueOnce({
      paymentId: null,
      creditsPaise: 0,
      discountCodeIds: [],
    });
    mockOwnSeat.mockResolvedValueOnce("pay_org_seat");

    expect(await (await ask({ appointmentType, ...over })).json()).toEqual({
      paymentId: "pay_org_seat",
      heldCreditsPaise: 0,
      currency: "INR",
    });
    expect(mockOwnSeat).toHaveBeenCalledWith("buyer", event);
  },
);

it.each([
  ["an empty plan", { planId: "" }],
  ["a malformed plan", { planId: "undefined" }],
  ["a malformed event", { eventId: "undefined" }],
  ["a malformed organisation", { organizationId: "personal" }],
  ["a malformed renewal", { renewsMentorshipId: "abc" }],
  ["a malformed weekly window", { availabilityWindowWeeklyId: "abc" }],
  ["a malformed custom window", { availabilityWindowCustomId: "abc" }],
])("refuses %s id with a 400 and reports nothing", async (_what, over) => {
  expect((await ask(over)).status).toBe(400);
  expect(mockHolds).not.toHaveBeenCalled();
  expect(mockReport).not.toHaveBeenCalled();
});

it("refuses a malformed expert id on the referral terms read the same way", async () => {
  const res = await referralPricing(
    new NextRequest(
      "http://localhost/api/checkout/referral-pricing?expertProfileId=undefined",
    ),
  );
  expect(res.status).toBe(400);
  expect(mockReport).not.toHaveBeenCalled();
});
