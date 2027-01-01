/**
 * @vitest-environment node
 */

/**
 * POST /api/payments/discounts/validate prices the discount with
 * `computeDiscountPaise`, the arithmetic checkout uses, so the preview and the
 * charge agree.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
vi.mock("@sentry/nextjs", () => ({ captureException: vi.fn() }));
vi.mock("../../lib/auth-server", () => ({
  getSession: vi.fn(async function () {
    return { user: { id: "user_1" } };
  }),
}));
const applyRateLimit = vi.hoisted(() =>
  vi.fn(async (): Promise<unknown> => null),
);
vi.mock("../../lib/rate-limit", () => ({
  __esModule: true,
  applyRateLimit,
  discountLimiter: {},
}));
const findUnique = vi.hoisted(() => vi.fn());
vi.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: {
    discountCode: { findUnique: (...a: unknown[]) => findUnique(...a) },
    expertProfile: {
      findUnique: async () => ({
        id: "0196f0a0-0000-7000-8000-000000000001",
        userId: "expert_1",
      }),
    },
  },
}));
vi.mock("../../lib/referrals/attribution", () => ({
  resolveCheckoutAttribution: async () => ({ promoFeeBps: 1000 }),
}));

import { NextRequest } from "next/server";
import { POST } from "../../app/api/payments/discounts/validate/route";
import { computeDiscountPaise } from "../../lib/payments/pricing/derive-checkout-amount";
import { platformFundedCapPaise } from "../../lib/payments/pricing/platform-funded-cap";
import { runAsUnregisteredPlatform } from "../fixtures/gst-registered";

function post(body: Record<string, unknown>) {
  return POST(
    new NextRequest("http://localhost/api/payments/discounts/validate", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    }),
  );
}

const base = {
  code: "SAVE25",
  isActive: true,
  expiresAt: null,
  maxUses: null,
  currentUses: 0,
  currency: "INR",
  discountType: "PERCENTAGE",
  percentBps: 2500,
  amountPaise: null,
  maxDiscountPaise: null,
};

beforeEach(() => vi.clearAllMocks());

describe("discount preview shares checkout's arithmetic and guard", () => {
  runAsUnregisteredPlatform();

  it("previews the same paise computeDiscountPaise derives for a capped PERCENTAGE code", async () => {
    const code = {
      ...base,
      discountType: "PERCENTAGE",
      percentBps: 2500,
      amountPaise: null,
      maxDiscountPaise: 20_000,
    };
    findUnique.mockResolvedValue(code);

    const res = await post({
      code: "save25",
      amount: 118_000,
      expertProfileId: "0196f0a0-0000-7000-8000-000000000001",
    });
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.valid).toBe(true);
    // The wire names the value its type reads; there is no dual-unit discountValue.
    expect(body).toMatchObject({ percentBps: 2500, amountPaise: null });
    expect(body).not.toHaveProperty("discountValue");
    // The code's own 20,000 cap is above the floor checkout applies (unregistered, 10 % take):
    // 10 % of 118,000 less ceil(3.54 % of 118,000) = 11,800 − 4,178.
    expect(
      computeDiscountPaise(118_000, {
        discountType: "PERCENTAGE",
        percentBps: 2500,
        amountPaise: null,
        maxDiscountPaise: 20_000,
      }),
    ).toBe(20_000);
    expect(body.discountAmount).toBe(
      platformFundedCapPaise({
        listPaise: 118_000,
        platformFeeBps: 1000,
        gstRegistered: false,
      }),
    );
    expect(body.discountAmount).toBe(7_622);
  });

  it("previews a FIXED_AMOUNT code in another currency as invalid", async () => {
    findUnique.mockResolvedValue({
      ...base,
      discountType: "FIXED_AMOUNT",
      percentBps: null,
      amountPaise: 5_000,
      maxDiscountPaise: null,
      currency: "USD",
    });

    const res = await post({ code: "save25", amount: 118_000 });

    expect(res.status).toBe(400);
    expect((await res.json()).valid).toBe(false);
  });

  it("refuses a negative amount at the edge and previews zero as a zero discount", async () => {
    findUnique.mockResolvedValue(base);

    expect((await post({ code: "save25", amount: -1 })).status).toBe(400);
    expect((await post({ code: "save25", amount: 500 })).status).toBe(400);
    const zero = await post({ code: "save25", amount: 0 });
    expect(zero.status).toBe(200);
    expect((await zero.json()).discountAmount ?? 0).toBe(0);
  });
});

describe("too many tries", () => {
  it("answers 429 with a message that says how long to wait, not that the code is invalid", async () => {
    const { NextResponse } = await import("next/server");
    applyRateLimit.mockResolvedValueOnce(
      NextResponse.json(
        {
          error: "Too many requests. Please try again later.",
          code: "RATE_LIMITED",
          retryAfterSeconds: 10,
        },
        { status: 429, headers: { "Retry-After": "10" } },
      ),
    );

    const res = await post({ code: "SAVE25", amountPaise: 100_000 });

    expect(res.status).toBe(429);
    expect(res.headers.get("Retry-After")).toBe("10");
    expect(await res.json()).toMatchObject({
      valid: false,
      code: "RATE_LIMITED",
      retryAfterSeconds: 10,
      message: "Too many tries. Try again in 10 seconds.",
    });
    expect(findUnique).not.toHaveBeenCalled();
  });
});
