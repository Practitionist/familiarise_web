/**
 * The nightly score catch-up on real rows: a refund settled after an expert's
 * score was computed is found, the score is recomputed without the refunded
 * review, a second run finds nothing, and only the expert a review names moves.
 */
import { describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";

import type { Tx } from "../../../lib/prisma";

/** While a test runs, the job's global client is the test's rolled-back transaction; `beforeTransaction` runs as a transaction opens. */
const mockRouting: {
  tx: Tx | null;
  beforeTransaction: ((tx: Tx) => Promise<void>) | null;
} = vi.hoisted(() => ({ tx: null, beforeTransaction: null }));
vi.mock("../../../lib/prisma", async () => {
  const actual = await vi.importActual<typeof import("../../../lib/prisma")>(
    "../../../lib/prisma",
  );
  const client = actual.default;
  const routed = new Proxy(client, {
    get(target, prop) {
      const tx = mockRouting.tx as unknown as Record<PropertyKey, unknown>;
      if (tx) {
        if (prop === "$transaction")
          return async (fn: (t: unknown) => unknown) => {
            await mockRouting.beforeTransaction?.(mockRouting.tx as Tx);
            return fn(tx);
          };
        return tx[prop];
      }
      const value = Reflect.get(target, prop);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  return { ...actual, __esModule: true, default: routed };
});
/** The checkpoint the last run left, standing in for the run history the lock double does not write. */
const mockCheckpoint: { value: string | null } = vi.hoisted(() => ({
  value: null,
}));
vi.mock("../../../lib/cron/with-cron-lock", async () => ({
  ...(await vi.importActual<typeof import("../../../lib/cron/with-cron-lock")>(
    "../../../lib/cron/with-cron-lock",
  )),
  withCronLock: (
    await vi.importActual<typeof import("../../fixtures/lock-mocks.vt")>(
      "../../fixtures/lock-mocks.vt",
    )
  ).runWithLease,
  readJobCheckpoint: async () => mockCheckpoint.value,
}));
/** Experts whose recompute throws, to prove they do not block the experts after them. */
const mockFailing = vi.hoisted(() => new Set<string>());
vi.mock("../../../lib/reviews", async () => {
  const actual = await vi.importActual<typeof import("../../../lib/reviews")>(
    "../../../lib/reviews",
  );
  return {
    ...actual,
    recomputeConsultantRating: (
      ...args: Parameters<typeof actual.recomputeConsultantRating>
    ) =>
      mockFailing.has(args[1])
        ? Promise.reject(new Error(`recompute of ${args[1]} failed`))
        : actual.recomputeConsultantRating(...args),
  };
});

import { recomputeConsultantRating } from "../../../lib/reviews";
import { catchUpReviewScores } from "../../../lib/reviews-score-catch-up";
import {
  publicReviewSelect,
  sanitisePublicReviews,
} from "../../../lib/data/review-public";
import { inRolledBackTransaction } from "../rollback-harness";
import {
  expert,
  groupReview,
  learner,
  oneToOne,
  pay,
  settleRefund,
  webinarWithCoHost,
} from "./review-harness";

const RUN_AT = new Date("2031-01-01T00:00:00Z");
/** Before each test the job drains whatever another suite committed, so counts are this test's own. */
const DRAINED_AT = new Date("2030-01-01T00:00:00Z");
const SCORED_AT = new Date(RUN_AT.getTime() - 60 * 60_000);
const SETTLED_AT = new Date(RUN_AT.getTime() - 30 * 60_000);

/** One run that carries its checkpoint to the next, as the run history does. */
async function run(now: Date, limit?: number) {
  const result = await catchUpReviewScores({ now, limit });
  mockCheckpoint.value = result.checkpoint ?? null;
  return result;
}

/** Runs until a run reaches the end of the experts. */
async function runPass(now: Date) {
  while ((await run(now)).hasMore);
}

async function inRoutedTransaction<T>(fn: (tx: Tx) => Promise<T>) {
  return inRolledBackTransaction(async (tx) => {
    mockRouting.tx = tx;
    try {
      await runPass(DRAINED_AT);
      mockCheckpoint.value = null;
      return await fn(tx);
    } finally {
      mockRouting.tx = null;
      mockRouting.beforeTransaction = null;
      mockFailing.clear();
    }
  });
}

const paid = { amountPaise: 100_000 };
const orgFunded = {
  amountPaise: 100_000,
  intent: `org_${randomUUID()}`,
  legs: [{ source: "WALLET", amountPaise: 100_000 }],
};

/** Refunds a reviewed booking's payment in full, after its expert was scored. */
async function refundedLater(tx: Tx, paymentId: string | null) {
  if (!paymentId) throw new Error("the review has no payment");
  await settleRefund(tx, paymentId, 100_000, SETTLED_AT);
}

const scoreOf = (tx: Tx, id: string) =>
  tx.expertProfile.findUniqueOrThrow({
    where: { id },
    select: {
      publishedRating: true,
      ratedReviewerCount: true,
      ratingAggregatedAt: true,
    },
  });

describe("catch-up-review-scores", () => {
  it("recomputes an expert after a full refund settles on a reviewed booking, then finds nothing", async () => {
    const out = await inRoutedTransaction(async (tx) => {
      const expertId = await expert(tx);
      for (let i = 0; i < 5; i++) await oneToOne(tx, expertId, 5, paid);
      const { paymentId } = await oneToOne(tx, expertId, 1, paid);
      await recomputeConsultantRating(tx, expertId, SCORED_AT);
      const before = await scoreOf(tx, expertId);
      await refundedLater(tx, paymentId);
      const first = await catchUpReviewScores({ now: RUN_AT });
      const after = await scoreOf(tx, expertId);
      const second = await catchUpReviewScores({
        now: new Date(RUN_AT.getTime() + 60_000),
      });
      return { before, first, after, second };
    });
    expect(out.before.publishedRating).toBeCloseTo(4.33, 2);
    expect(out.first).toEqual({
      found: 1,
      recomputed: 1,
      failed: 0,
      hasMore: false,
      checkpoint: null,
    });
    expect(out.after).toEqual({
      publishedRating: 5,
      ratedReviewerCount: 5,
      ratingAggregatedAt: RUN_AT,
    });
    expect(out.second.found).toBe(0);
  });

  it("finds an expert never scored whose refund settled 72 hours ago, then finds nothing", async () => {
    const out = await inRoutedTransaction(async (tx) => {
      const expertId = await expert(tx);
      const { paymentId } = await oneToOne(tx, expertId, 5, paid);
      if (!paymentId) throw new Error("the review has no payment");
      await settleRefund(
        tx,
        paymentId,
        100_000,
        new Date(RUN_AT.getTime() - 72 * 60 * 60_000),
      );
      const first = await catchUpReviewScores({ now: RUN_AT });
      const scored = await scoreOf(tx, expertId);
      const second = await catchUpReviewScores({
        now: new Date(RUN_AT.getTime() + 60_000),
      });
      return { first, scored, second };
    });
    expect(out.first.found).toBe(1);
    expect(out.scored.ratingAggregatedAt).toEqual(RUN_AT);
    expect(out.second.found).toBe(0);
  });

  it("works through more experts than one run's limit across runs", async () => {
    const out = await inRoutedTransaction(async (tx) => {
      const ids: string[] = [];
      for (let i = 0; i < 3; i++) {
        const expertId = await expert(tx);
        const { paymentId } = await oneToOne(tx, expertId, 5, paid);
        await refundedLater(tx, paymentId);
        ids.push(expertId);
      }
      const first = await catchUpReviewScores({ now: RUN_AT, limit: 2 });
      const second = await catchUpReviewScores({ now: RUN_AT, limit: 2 });
      const third = await catchUpReviewScores({ now: RUN_AT, limit: 2 });
      const stamped = [];
      for (const id of ids) stamped.push(await scoreOf(tx, id));
      return { runs: [first, second, third], stamped };
    });
    expect(out.runs.map((r) => [r.recomputed, r.hasMore])).toEqual([
      [2, true],
      [1, false],
      [0, false],
    ]);
    expect(out.stamped.map((s) => s.ratingAggregatedAt)).toEqual([
      RUN_AT,
      RUN_AT,
      RUN_AT,
    ]);
  });

  it.each([
    ["before", new Date("2026-12-27T00:00:00Z")],
    ["after", new Date("2027-01-15T00:00:00Z")],
  ])(
    "recomputes once an expert the earlier rules scored on a date %s the old cutoff, with no refund to prompt it",
    async (_when, stampedAt) => {
      const out = await inRoutedTransaction(async (tx) => {
        const expertId = await expert(tx);
        for (let i = 0; i < 5; i++) await oneToOne(tx, expertId, 5, null);
        await tx.expertProfile.update({
          where: { id: expertId },
          data: {
            publishedRating: 5,
            ratedReviewerCount: 5,
            ratingAggregatedAt: stampedAt,
          },
        });
        const first = await catchUpReviewScores({ now: RUN_AT });
        const scored = await scoreOf(tx, expertId);
        const second = await catchUpReviewScores({ now: RUN_AT });
        return { first: first.found, scored, second: second.found };
      });
      expect(out).toEqual({
        first: 1,
        scored: {
          publishedRating: null,
          ratedReviewerCount: 0,
          ratingAggregatedAt: RUN_AT,
        },
        second: 0,
      });
    },
  );

  it("never recomputes again an expert the current rules scored, whatever the date", async () => {
    const out = await inRoutedTransaction(async (tx) => {
      const expertId = await expert(tx);
      for (let i = 0; i < 5; i++) await oneToOne(tx, expertId, 5, paid);
      await recomputeConsultantRating(
        tx,
        expertId,
        new Date("2026-12-20T00:00:00Z"),
      );
      return (await catchUpReviewScores({ now: RUN_AT })).found;
    });
    expect(out).toBe(0);
  });

  it("skips an expert a review write scored under the current rules after the window read it as due", async () => {
    const reviewedAt = new Date(RUN_AT.getTime() - 10 * 60_000);
    const out = await inRoutedTransaction(async (tx) => {
      const expertId = await expert(tx);
      await oneToOne(tx, expertId, 5, paid);
      mockRouting.beforeTransaction = async (t) => {
        mockRouting.beforeTransaction = null;
        await recomputeConsultantRating(t, expertId, reviewedAt);
      };
      const run = await catchUpReviewScores({ now: RUN_AT });
      return { run, scored: await scoreOf(tx, expertId) };
    });
    expect(out.run.recomputed).toBe(0);
    expect(out.scored.ratingAggregatedAt).toEqual(reviewedAt);
  });

  it("an expert whose recompute keeps failing does not stop the experts after it, and is tried again next pass", async () => {
    const out = await inRoutedTransaction(async (tx) => {
      const ids: string[] = [];
      for (let i = 0; i < 3; i++) {
        const expertId = await expert(tx);
        await oneToOne(tx, expertId, 5, paid);
        ids.push(expertId);
      }
      ids.sort();
      mockFailing.add(ids[0]).add(ids[1]);
      const first = await run(RUN_AT, 2);
      const second = await run(RUN_AT, 2);
      const third = await run(RUN_AT, 2);
      return {
        runs: [first, second, third].map((r) => [r.recomputed, r.failed]),
        lastStamped: (await scoreOf(tx, ids[2])).ratingAggregatedAt,
      };
    });
    expect(out).toEqual({
      runs: [
        [0, 2],
        [1, 0],
        [0, 2],
      ],
      lastStamped: RUN_AT,
    });
  });

  it("an organisation-funded booking refunded in full to the organisation is tagged Refunded and stops counting", async () => {
    const out = await inRoutedTransaction(async (tx) => {
      const expertId = await expert(tx);
      for (let i = 0; i < 5; i++) await oneToOne(tx, expertId, 4, paid);
      const org = await oneToOne(tx, expertId, 1, orgFunded);
      await recomputeConsultantRating(tx, expertId, SCORED_AT);
      const before = await scoreOf(tx, expertId);
      await refundedLater(tx, org.paymentId);
      const run = await catchUpReviewScores({ now: RUN_AT });
      const after = await scoreOf(tx, expertId);
      const card = await tx.expertReview.findMany({
        relationLoadStrategy: "join",
        where: { id: org.reviewId },
        select: publicReviewSelect,
      });
      return {
        before,
        run,
        after,
        tag: sanitisePublicReviews(card)[0].engagement,
      };
    });
    expect(out.before.publishedRating).toBe(3.5);
    expect(out.run.recomputed).toBe(1);
    expect(out.after.publishedRating).toBe(4);
    expect(out.tag).toBe("REFUNDED");
  });

  it("recomputes only the expert a group review names, never a co-presenter of the event", async () => {
    const out = await inRoutedTransaction(async (tx) => {
      const hostId = await expert(tx);
      const presenterId = await expert(tx);
      const event = await webinarWithCoHost(tx, hostId, presenterId);
      const who = await learner(tx);
      const paymentId = await pay(tx, who.userId, event.appointmentId, paid);
      await groupReview(tx, hostId, event, who.id);
      await recomputeConsultantRating(tx, hostId, SCORED_AT);
      await recomputeConsultantRating(tx, presenterId, SCORED_AT);
      await refundedLater(tx, paymentId);
      const run = await catchUpReviewScores({ now: RUN_AT });
      return {
        run,
        host: await scoreOf(tx, hostId),
        presenter: await scoreOf(tx, presenterId),
      };
    });
    expect(out.run.found).toBe(1);
    expect(out.host.ratingAggregatedAt).toEqual(RUN_AT);
    expect(out.presenter.ratingAggregatedAt).toEqual(SCORED_AT);
  });
});
