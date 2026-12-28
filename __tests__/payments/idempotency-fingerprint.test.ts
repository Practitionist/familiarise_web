/**
 * @vitest-environment node
 */

/**
 * A checkout replay under the same key must carry the same priced inputs: a
 * coupon, credits, org or window changed after the first click is a new
 * attempt, never the old order at the old price.
 */
import { describe, expect, it, vi } from "vitest";
const findFirst = vi.hoisted(() => vi.fn());
vi.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: { payment: { findFirst: (...a: unknown[]) => findFirst(...a) } },
}));

import {
  checkoutRequestFingerprint,
  replayByIdempotencyKey,
} from "../../lib/payments/operations/checkout-replay";

const base = {
  appointmentType: "CONSULTATION" as const,
  planId: "plan-1",
  startsAt: "2030-01-01T10:00:00.000Z",
  endsAt: "2030-01-01T11:00:00.000Z",
  paymentGateway: "RAZORPAY" as const,
};

describe("checkout request fingerprint", () => {
  it("is stable for the same priced inputs and moves with each of them", () => {
    const fp = checkoutRequestFingerprint(base);
    expect(checkoutRequestFingerprint({ ...base })).toBe(fp);
    expect(
      checkoutRequestFingerprint({ ...base, discountCode: "SAVE10" }),
    ).not.toBe(fp);
    expect(
      checkoutRequestFingerprint({ ...base, useReferralCredits: true }),
    ).not.toBe(fp);
    expect(
      checkoutRequestFingerprint({ ...base, organizationId: "org-1" }),
    ).not.toBe(fp);
    expect(
      checkoutRequestFingerprint({
        ...base,
        startsAt: "2030-01-01T12:00:00.000Z",
      }),
    ).not.toBe(fp);
    // Notes do not change what is charged.
    expect(checkoutRequestFingerprint({ ...base, notes: "hi" })).toBe(fp);
    expect(fp).toHaveLength(64);
  });

  it("reads one instant the same however it is spelled", () => {
    expect(
      checkoutRequestFingerprint({
        ...base,
        startsAt: "2030-01-01T10:00:00Z",
        endsAt: "2030-01-01T11:00:00Z",
      }),
    ).toBe(checkoutRequestFingerprint(base));
  });
});

const classSeat = {
  appointmentType: "CLASS" as const,
  planId: "plan-1",
  eventId: "class-1",
  paymentGateway: "RAZORPAY" as const,
  classSessionsShown: [2, 4],
};

describe("a class attempt is identified by the sessions its page showed", () => {
  it("moves with the list, as a set of numbers", () => {
    const fp = checkoutRequestFingerprint(classSeat);
    expect(
      checkoutRequestFingerprint({ ...classSeat, classSessionsShown: [3, 4] }),
    ).not.toBe(fp);
    expect(
      checkoutRequestFingerprint({ ...classSeat, classSessionsShown: [4] }),
    ).not.toBe(fp);
    expect(
      checkoutRequestFingerprint({
        ...classSeat,
        classSessionsShown: [4, 2, 2],
      }),
    ).toBe(fp);
  });

  it("leaves every other checkout's fingerprint as it was", () => {
    expect(checkoutRequestFingerprint(base)).toBe(
      "25f5aa43255182bc012b651a2364b72b47c2d62fa750aa53d27e503f2be8b0da",
    );
  });
});

it("a confirmed overlap with the learner's own seat is a new attempt", () => {
  const asked = checkoutRequestFingerprint(base);
  expect(checkoutRequestFingerprint({ ...base, acceptSeatClash: false })).toBe(
    asked,
  );
  expect(
    checkoutRequestFingerprint({ ...base, acceptSeatClash: true }),
  ).not.toBe(asked);
});

/** The body of a replay that answered; anything else fails the test. */
async function bodyOf(
  result: Awaited<ReturnType<typeof replayByIdempotencyKey>>,
): Promise<unknown> {
  if (!(result instanceof Response)) throw new Error("expected an answer");
  return result.json();
}

describe("replayByIdempotencyKey × fingerprint", () => {
  const stored = {
    id: "pay-1",
    paymentIntent: "order_1",
    paymentStatus: "PENDING",
    paymentGateway: "RAZORPAY",
    amountPaise: 100_000,
    currency: "INR",
    appointmentId: "apt-1",
    isMockPayment: false,
    expiresAt: new Date(Date.now() + 600_000),
  };

  it("refuses to replay an order minted for different priced inputs", async () => {
    findFirst.mockResolvedValueOnce({
      ...stored,
      requestFingerprint: checkoutRequestFingerprint(base),
    });
    const result = await replayByIdempotencyKey(
      "user-1",
      "key-1",
      checkoutRequestFingerprint({ ...base, discountCode: "SAVE10" }),
    );
    expect(result).toEqual({
      newAttempt: "inputs_changed",
      lastTotalPaise: 100_000,
      paymentId: "pay-1",
      paymentIntent: "order_1",
    });
  });

  it.each([
    ["the page shows the order's own total", 100_000, true],
    ["the page keeps fractional paise", 99_999, true],
    ["the page now shows a higher total", 120_000, true],
    ["the page now shows a lower total", 90_000, false],
  ])(
    "an open order of ₹1,000.00 where %s",
    async (_what, shownTotalPaise, replayed) => {
      const fp = checkoutRequestFingerprint(base);
      findFirst.mockResolvedValueOnce({ ...stored, requestFingerprint: fp });
      const result = await replayByIdempotencyKey(
        "user-1",
        "key-1",
        fp,
        shownTotalPaise,
      );
      if (replayed) {
        expect(result).toBeInstanceOf(Response);
      } else {
        expect(result).toEqual({
          newAttempt: "order_above_shown_total",
          lastTotalPaise: 100_000,
          paymentId: "pay-1",
          paymentIntent: "order_1",
        });
      }
    },
  );

  it("replays the open order for the same priced inputs", async () => {
    const fp = checkoutRequestFingerprint(base);
    findFirst.mockResolvedValueOnce({ ...stored, requestFingerprint: fp });
    const result = await replayByIdempotencyKey("user-1", "key-1", fp);
    expect(await bodyOf(result)).toMatchObject({
      reused: true,
      orderId: "order_1",
    });
  });

  it("treats the same key under another class session list as a new attempt, never a replay", async () => {
    findFirst.mockResolvedValueOnce({
      ...stored,
      requestFingerprint: checkoutRequestFingerprint(classSeat),
    });
    const result = await replayByIdempotencyKey(
      "user-1",
      "key-1",
      checkoutRequestFingerprint({ ...classSeat, classSessionsShown: [3, 4] }),
    );
    expect(result).toMatchObject({ newAttempt: "inputs_changed" });
  });

  // Only the payment is read: what the class has on sale now plays no part.
  it.each([
    ["an open order", {}, { reused: true, orderId: "order_1" }],
    [
      "a confirmed seat",
      {
        paymentStatus: "SUCCEEDED",
        description: null,
        refundOwedKey: null,
        refunds: [],
        appointment: { deletedAt: null, participants: [{ id: "seat-1" }] },
      },
      { reused: true, outcome: "booked", appointmentId: "apt-1" },
    ],
  ])(
    "answers a class retry under the same key and list with %s as first sold",
    async (_what, row, answer) => {
      const fp = checkoutRequestFingerprint(classSeat);
      findFirst.mockResolvedValueOnce({
        ...stored,
        ...row,
        requestFingerprint: fp,
      });
      const result = await replayByIdempotencyKey("user-1", "key-1", fp);
      expect(await bodyOf(result)).toMatchObject(answer);
    },
  );

  it("refuses a lapsed hold, so the client starts a new attempt", async () => {
    const fp = checkoutRequestFingerprint(base);
    const lapsedAt = new Date(Date.now() - 60_000);
    findFirst.mockResolvedValueOnce({
      ...stored,
      expiresAt: lapsedAt,
      requestFingerprint: fp,
    });
    const result = await replayByIdempotencyKey("user-1", "key-1", fp);
    expect(await bodyOf(result)).toMatchObject({
      errorType: "CHECKOUT_HOLD_EXPIRED",
    });
  });
});
