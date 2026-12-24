/**
 * @vitest-environment node
 */

/**
 * The single published score, for an expert and for each webinar or class plan:
 *
 *   1. Each distinct reviewer has one vote, the unrounded mean of their counted
 *      reviews in the pool (the expert's, or the plan's).
 *   2. A score publishes once MIN_DISTINCT_REVIEWERS have voted; below that it
 *      is NULL, never 0, and the count is still written.
 *   3. Only reviews `countsTowardScore` accepts vote: a free, refunded or
 *      staff-excluded review does not, though its author may vote by another.
 *   4. Every paying person counts the same, 1:1 client or webinar attendee.
 *   5. A plan's score spans all its runs; an attendee of two runs votes once.
 *   6. The score is the plain mean of the votes, stored to 2 decimals.
 *   7. The expert's review activity is the creation date of their newest live
 *      counted review, NULL when none counts.
 */

import { describe, expect, it, vi } from "vitest";
vi.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: {},
}));

import {
  recomputeConsultantRating,
  reviewPlan,
  reviewerVotes,
  scoreVotes,
  SCORING_RULES_VERSION,
  type ScorableReview,
  type ScoringTx,
} from "@/lib/reviews";
import { MIN_DISTINCT_REVIEWERS } from "@/lib/reviews-display";
import { reviewers, scorable } from "../fixtures/scorable-review";

const NOW = new Date("2026-12-28T00:00:00Z");
const WEBINAR = { kind: "webinar" as const, id: "webinar-plan-1" };

type PlanWrite = [
  id: string,
  score: { publishedRating: number | null; ratedReviewerCount: number },
];

/** Narrows one bound array of the raw plan write, so a change to its bindings fails here. */
function boundArray<T>(value: unknown, is: (item: unknown) => item is T): T[] {
  if (!Array.isArray(value) || !value.every(is)) {
    throw new Error(`unexpected plan write binding: ${String(value)}`);
  }
  return value;
}
const isString = (v: unknown): v is string => typeof v === "string";
const isNumber = (v: unknown): v is number => typeof v === "number";
const isRating = (v: unknown): v is number | null => v === null || isNumber(v);

/** The plan scores one raw `UPDATE … FROM unnest(ids, ratings, counts)` statement writes. */
function rawPlanWrites(sql: { sql: string; values: unknown[] }) {
  const ids = boundArray(sql.values[0], isString);
  const ratings = boundArray(sql.values[1], isRating);
  const counts = boundArray(sql.values[2], isNumber);
  const rows: PlanWrite[] = ids.map((id, i) => [
    id,
    { publishedRating: ratings[i], ratedReviewerCount: counts[i] },
  ]);
  return { kind: sql.sql.includes('"ClassPlan"') ? "class" : "webinar", rows };
}

/** Runs the recompute over one expert's rows on a transaction that counts every statement; read B answers the live rows of the touched plans. */
async function recompute(rows: ScorableReview[]) {
  const findMany = vi
    .fn()
    .mockImplementation(async (args: { where: object }) =>
      "expertProfileId" in args.where
        ? rows
        : rows.filter((r) => r.deletedAt === null && reviewPlan(r) !== null),
    );
  const profile = vi.fn().mockResolvedValue({});
  const executeRaw = vi.fn().mockResolvedValue(0);
  const tx: ScoringTx = {
    expertReview: { findMany },
    expertProfile: { update: profile },
    $executeRaw: executeRaw,
  };
  await recomputeConsultantRating(tx, "expert-1", NOW);
  const raw = executeRaw.mock.calls.map((c) => rawPlanWrites(c[0]));
  const planWrites = (kind: "webinar" | "class") =>
    raw.filter((w) => w.kind === kind).flatMap((w) => w.rows);
  return {
    reads: findMany.mock.calls.length,
    planStatements: executeRaw.mock.calls.length,
    person: profile.mock.calls[0][0].data,
    webinar: planWrites("webinar"),
    class: planWrites("class"),
  };
}

describe("one vote per distinct reviewer", () => {
  it("a reviewer with a 5, a 3 and a 4 votes 4.0", () => {
    expect(
      reviewerVotes([
        { learnerProfileId: "a", rating: 5 },
        { learnerProfileId: "a", rating: 3 },
        { learnerProfileId: "a", rating: 4 },
      ]),
    ).toEqual([4]);
  });

  it("4 distinct reviewers publish NULL with their count, and 5 publish", () => {
    expect(scoreVotes([5, 5, 5, 5])).toEqual({ published: null, count: 4 });
    expect(MIN_DISTINCT_REVIEWERS).toBe(5);
    expect(scoreVotes([5, 5, 5, 5, 4])).toEqual({ published: 4.8, count: 5 });
  });

  it("rounds the stored score to 2 decimals", () => {
    expect(scoreVotes([5, 4, 4, 4, 4, 4]).published).toBe(4.17);
  });

  it("the person score gives the three-review reviewer one vote beside four others", async () => {
    const out = await recompute([
      ...reviewers("other", 4, 5),
      scorable("a", 5),
      scorable("a", 3, { plan: WEBINAR }),
      scorable("a", 4, { plan: WEBINAR }),
    ]);
    expect(out.person).toEqual({
      publishedRating: 4.8,
      ratedReviewerCount: 5,
      lastCountedReviewAt: new Date("2026-12-01T00:00:00Z"),
      ratingAggregatedAt: NOW,
      scoringRulesVersion: SCORING_RULES_VERSION,
    });
  });
});

describe("only counted reviews vote", () => {
  it("a free or refunded review is not a voter unless the same person has a counted one", async () => {
    const out = await recompute([
      ...reviewers("paid", 4, 5),
      scorable("free", 1, { paidPaise: 0 }),
      scorable("refunded-only", 1, { refunded: true }),
      scorable("mixed", 1, { refunded: true }),
      scorable("mixed", 3),
    ]);
    expect(out.person).toMatchObject({
      publishedRating: 4.6,
      ratedReviewerCount: 5,
    });
  });

  it("a staff-excluded review is not counted", async () => {
    const out = await recompute([
      ...reviewers("paid", 4, 5),
      scorable("excluded", 1, { excluded: true }),
    ]);
    expect(out.person).toMatchObject({
      publishedRating: null,
      ratedReviewerCount: 4,
    });
  });
});

describe("every paying person counts the same", () => {
  it("a 120-attendee webinar and 5 clients give the plain per-person mean", async () => {
    const out = await recompute([
      ...reviewers("client", 4, 5),
      scorable("client-4", 4),
      ...reviewers("attendee", 120, 4, { plan: WEBINAR }),
    ]);
    // (4 × 5 + 4 + 120 × 4) / 125 = 504 / 125 = 4.032
    expect(out.person).toMatchObject({
      publishedRating: 4.03,
      ratedReviewerCount: 125,
    });
    expect(out.webinar).toEqual([
      [WEBINAR.id, { publishedRating: 4, ratedReviewerCount: 120 }],
    ]);
  });
});

describe("the plan score", () => {
  it("spans the plan's runs and counts a two-run attendee once", async () => {
    const out = await recompute([
      scorable("twice", 2, { plan: WEBINAR }),
      scorable("twice", 4, { plan: WEBINAR }),
      ...reviewers("once", 4, 5, { plan: WEBINAR }),
    ]);
    expect(out.webinar).toEqual([
      [WEBINAR.id, { publishedRating: 4.6, ratedReviewerCount: 5 }],
    ]);
  });

  it("a plan whose only review was withdrawn is still written, back to NULL and 0", async () => {
    const out = await recompute([
      ...reviewers("client", 5, 4),
      scorable("gone", 5, {
        plan: { kind: "class", id: "class-plan-1" },
        removed: true,
      }),
    ]);
    expect(out.class).toEqual([
      ["class-plan-1", { publishedRating: null, ratedReviewerCount: 0 }],
    ]);
    expect(out.person).toMatchObject({
      publishedRating: 4,
      ratedReviewerCount: 5,
    });
  });

  it("reads the plans' reviews only when the expert's reviews touch a plan", async () => {
    expect((await recompute(reviewers("client", 5, 4))).reads).toBe(1);
    expect(
      (await recompute(reviewers("attendee", 1, 4, { plan: WEBINAR }))).reads,
    ).toBe(2);
  });
});

describe("the statement count", () => {
  it("writes the scores of six reviewed plans in at most one statement per plan kind", async () => {
    const plans = [1, 2, 3].flatMap((i) => [
      { kind: "webinar" as const, id: `webinar-plan-${i}` },
      { kind: "class" as const, id: `class-plan-${i}` },
    ]);
    const out = await recompute(
      plans.flatMap((plan) => reviewers(plan.id, 5, 4, { plan })),
    );
    expect(out.planStatements).toBeLessThanOrEqual(2);
    expect(out.webinar).toHaveLength(3);
    expect(out.class).toEqual(
      [1, 2, 3].map((i) => [
        `class-plan-${i}`,
        { publishedRating: 4, ratedReviewerCount: 5 },
      ]),
    );
  });
});

describe("the expert's review activity", () => {
  const day = (d: number) => new Date(Date.UTC(2026, 11, d));

  it("is the creation date of the newest counted review; a removed, excluded, refunded or free review is not counted", async () => {
    const out = await recompute([
      scorable("a", 5, { createdAt: day(2) }),
      scorable("b", 4, { createdAt: day(5), plan: WEBINAR }),
      scorable("c", 5, { createdAt: day(9), removed: true }),
      scorable("d", 1, { createdAt: day(10), excluded: true }),
      scorable("e", 1, { createdAt: day(11), refunded: true }),
      scorable("f", 1, { createdAt: day(12), paidPaise: 0 }),
    ]);
    expect(out.person.lastCountedReviewAt).toEqual(day(5));
  });

  it("is NULL when no review counts", async () => {
    const out = await recompute([
      scorable("a", 5, { createdAt: day(3), refunded: true }),
    ]);
    expect(out.person.lastCountedReviewAt).toBeNull();
  });

  it("does not move when the newest review is edited", async () => {
    const written = scorable("a", 5, { createdAt: day(4) });
    const before = await recompute([written]);
    const after = await recompute([{ ...written, rating: 2 }]);
    expect(after.person.lastCountedReviewAt).toEqual(
      before.person.lastCountedReviewAt,
    );
    expect(after.person.lastCountedReviewAt).toEqual(day(4));
  });
});
