/**
 * @vitest-environment node
 */

/** Three free trials in any 30 days, counted from zero after the learner buys, and never against them for what others did. */

import { describe, expect, it } from "vitest";
import {
  freeTrialAgainAt,
  freeTrialLimitMessage,
} from "@/lib/trials/free-trial-limit";

const NOW = new Date("2026-12-28T06:30:00Z");
const DAY = 86_400_000;
const daysAgo = (days: number) => new Date(NOW.getTime() - days * DAY);

interface World {
  trials?: { days: number; cancelledBy?: "learner" | "expert" | "system" }[];
  payments?: {
    days: number;
    paise?: number;
    refundedPaise?: number;
    source?: string;
  }[];
}

const again = ({ trials = [], payments = [] }: World) => {
  const rows = trials
    .map((t, i) => ({
      id: `t${i}`,
      status: t.cancelledBy ? "CANCELLED" : "COMPLETED",
      requestedAt: daysAgo(t.days),
      by: t.cancelledBy,
    }))
    .sort((a, b) => b.requestedAt.getTime() - a.requestedAt.getTime());
  const db = {
    trial: {
      findMany: async (q: { where: { requestedAt: { gt: Date } } }) =>
        rows.filter((r) => r.requestedAt > q.where.requestedAt.gt),
    },
    payment: {
      findMany: async (q: { where: { createdAt: { gt: Date } } }) =>
        payments
          .map((p) => ({
            amountPaise: p.paise ?? 50_000,
            createdAt: daysAgo(p.days),
            capturedAt: null,
            legs: [{ source: p.source ?? "CARD" }],
            refunds: p.refundedPaise ? [{ amountPaise: p.refundedPaise }] : [],
          }))
          .filter((p) => p.createdAt > q.where.createdAt.gt),
    },
    bookingStatusHistory: {
      findMany: async (q: { where: { entityId: { in: string[] } } }) =>
        rows
          .filter(
            (r) => r.by === "learner" && q.where.entityId.in.includes(r.id),
          )
          .map((r) => ({ entityId: r.id })),
    },
  };
  return freeTrialAgainAt(
    db as unknown as Parameters<typeof freeTrialAgainAt>[0],
    { learnerProfileId: "lp-1", learnerUserId: "u-1" },
    NOW,
  );
};

const THREE = [{ days: 20 }, { days: 9 }, { days: 2 }];

describe("a learner's free trials", () => {
  it("stops at three in 30 days, until the oldest of them is 30 days old", async () => {
    expect(await again({ trials: THREE.slice(1) })).toBeNull();
    expect(await again({ trials: THREE })).toEqual(daysAgo(20 - 30));
    expect(
      await again({ trials: [{ days: 31 }, ...THREE.slice(1)] }),
    ).toBeNull();
  });

  it("starts again from zero once the learner buys, a paid trial included", async () => {
    expect(await again({ trials: THREE, payments: [{ days: 1 }] })).toBeNull();
    // Bought before the last three: they all count.
    expect(await again({ trials: THREE, payments: [{ days: 25 }] })).toEqual(
      daysAgo(-10),
    );
  });

  it.each([
    ["refunded in full", { days: 1, refundedPaise: 50_000 }],
    ["paid for by the learner's organisation", { days: 1, source: "WALLET" }],
  ])("does not start again on a booking %s", async (_what, payment) => {
    expect(await again({ trials: THREE, payments: [payment] })).not.toBeNull();
  });

  it("counts a cancelled trial only when the learner cancelled it", async () => {
    const withLast = (cancelledBy: "learner" | "expert" | "system") =>
      again({ trials: [...THREE.slice(0, 2), { days: 2, cancelledBy }] });
    expect(await withLast("expert")).toBeNull();
    expect(await withLast("system")).toBeNull();
    expect(await withLast("learner")).toEqual(daysAgo(-10));
  });
});

it("says when they can book again and that buying resets it", () => {
  const message = freeTrialLimitMessage(
    new Date("2027-01-07T20:00:00Z"),
    "Asia/Kolkata",
  );
  expect(message).toBe(
    "You've booked 3 free trials in the last 30 days. You can book another after 8 Jan 2027, or as soon as you've paid for any booking.",
  );
});
