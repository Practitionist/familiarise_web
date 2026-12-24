/**
 * The single expert score and the per-plan score on real rows: one recompute
 * writes the expert and every plan their reviews touch, a plan counts each
 * attendee once across its runs, a withdrawn last review resets its plan, two
 * concurrent reviews both land, a plan below the floor is written back to NULL,
 * an erased reviewer still votes, a co-presenter
 * is not scored, the range CHECKs refuse 0 and 6, and "Recently reviewed"
 * follows the newest counted review, not the last recompute.
 */
import { describe, expect, it } from "vitest";
import { Prisma } from "@prisma/client";

import prisma, { type Tx } from "../../../lib/prisma";
import { isCheckViolation } from "../../../lib/db/pg-errors";
import { withSerializableRetry } from "../../../lib/db/serializable-retry";
import { recomputeConsultantRating } from "../../../lib/reviews";
import { orderByForSort } from "../../../lib/data/explore-experts";
import { anonymiseOwnReviewsTx } from "../../../lib/compliance/erasure/kept-records";
import { inRolledBackTransaction } from "../rollback-harness";
import { relaxedInsert } from "../relaxed-insert-harness";
import {
  futureAt,
  gate,
  HOUR_MS,
  seedConsultee,
  seedHost,
  seedOneToOne,
} from "../booking/harness";
import {
  expert,
  learner,
  oneToOne,
  paidGroupReview,
  planRuns,
  webinarWithCoHost,
} from "./review-harness";

const NOW = new Date("2026-12-28T00:00:00Z");
const SCORE = { publishedRating: true, ratedReviewerCount: true } as const;
const paid = { amountPaise: 100_000 };

const personScore = (tx: Tx, id: string) =>
  tx.expertProfile.findUniqueOrThrow({ where: { id }, select: SCORE });

describe("one recompute writes the expert and the plans their reviews touch", () => {
  it("a webinar plan's score spans its two runs and counts a two-run attendee once; a class plan is written too", async () => {
    const out = await inRolledBackTransaction(async (tx) => {
      const hostId = await expert(tx);
      const [first, second] = await planRuns(tx, hostId, "webinar", 2);
      const [classRun] = await planRuns(tx, hostId, "class", 1);
      const both = await learner(tx);
      await paidGroupReview(tx, hostId, first, both, 2);
      await paidGroupReview(tx, hostId, second, both, 4);
      for (let i = 0; i < 4; i++)
        await paidGroupReview(tx, hostId, first, await learner(tx), 5);
      await paidGroupReview(tx, hostId, classRun, await learner(tx), 1);
      await recomputeConsultantRating(tx, hostId, NOW);
      return {
        person: await personScore(tx, hostId),
        webinar: await tx.webinarPlan.findUniqueOrThrow({
          where: { id: first.planId },
          select: SCORE,
        }),
        class: await tx.classPlan.findUniqueOrThrow({
          where: { id: classRun.planId },
          select: SCORE,
        }),
      };
    });
    // Webinar votes: 3 (mean of 2 and 4) and four 5s → 23 / 5.
    expect(out.webinar).toEqual({
      publishedRating: 4.6,
      ratedReviewerCount: 5,
    });
    expect(out.class).toEqual({ publishedRating: null, ratedReviewerCount: 1 });
    // Person votes: the same five plus the class reviewer's 1 → 24 / 6.
    expect(out.person).toEqual({ publishedRating: 4, ratedReviewerCount: 6 });
  });

  it("withdrawing a plan's last review sets that plan back to NULL and 0", async () => {
    const out = await inRolledBackTransaction(async (tx) => {
      const hostId = await expert(tx);
      const [run] = await planRuns(tx, hostId, "class", 1);
      const reviewId = await paidGroupReview(
        tx,
        hostId,
        run,
        await learner(tx),
        5,
      );
      await recomputeConsultantRating(tx, hostId, NOW);
      const before = await tx.classPlan.findUniqueOrThrow({
        where: { id: run.planId },
        select: SCORE,
      });
      await tx.expertReview.update({
        where: { id: reviewId },
        data: { deletedAt: NOW, removedBy: "AUTHOR" },
      });
      await recomputeConsultantRating(tx, hostId, NOW);
      const after = await tx.classPlan.findUniqueOrThrow({
        where: { id: run.planId },
        select: SCORE,
      });
      return { before, after };
    });
    expect(out.before).toEqual({
      publishedRating: null,
      ratedReviewerCount: 1,
    });
    expect(out.after).toEqual({ publishedRating: null, ratedReviewerCount: 0 });
  });

  it("erasure's review step leaves the star and the learner profile, so the reviewer still counts once", async () => {
    const out = await inRolledBackTransaction(async (tx) => {
      const expertId = await expert(tx);
      const reviews = [];
      for (let i = 0; i < 5; i++)
        reviews.push(await oneToOne(tx, expertId, 4, paid));
      const before = await tx.expertReview.findUniqueOrThrow({
        where: { id: reviews[0].reviewId },
        select: {
          learnerProfileId: true,
          learnerProfile: { select: { userId: true } },
        },
      });
      await tx.user.update({
        where: { id: before.learnerProfile.userId },
        data: { erasedAt: NOW },
      });
      await anonymiseOwnReviewsTx(tx, before.learnerProfile.userId);
      await recomputeConsultantRating(tx, expertId, NOW);
      return {
        person: await personScore(tx, expertId),
        review: await tx.expertReview.findUniqueOrThrow({
          where: { id: reviews[0].reviewId },
          select: {
            learnerProfileId: true,
            rating: true,
            isAnonymous: true,
            reviewDescription: true,
          },
        }),
        learnerProfileId: before.learnerProfileId,
      };
    });
    expect(out.review).toEqual({
      learnerProfileId: out.learnerProfileId,
      rating: 4,
      isAnonymous: true,
      reviewDescription: null,
    });
    expect(out.person).toEqual({ publishedRating: 4, ratedReviewerCount: 5 });
  });

  it("writes a plan that drops below the floor back to NULL with its count, beside a plan that stays published", async () => {
    const out = await inRolledBackTransaction(async (tx) => {
      const hostId = await expert(tx);
      const [kept] = await planRuns(tx, hostId, "webinar", 1);
      const [dropped] = await planRuns(tx, hostId, "webinar", 1);
      for (let i = 0; i < 5; i++)
        await paidGroupReview(tx, hostId, kept, await learner(tx), 5);
      const droppedReviews = [];
      for (let i = 0; i < 5; i++)
        droppedReviews.push(
          await paidGroupReview(tx, hostId, dropped, await learner(tx), 3),
        );
      await recomputeConsultantRating(tx, hostId, NOW);
      const plan = (id: string) =>
        tx.webinarPlan.findUniqueOrThrow({ where: { id }, select: SCORE });
      const before = await plan(dropped.planId);
      await tx.expertReview.update({
        where: { id: droppedReviews[0] },
        data: { deletedAt: NOW, removedBy: "AUTHOR" },
      });
      await recomputeConsultantRating(tx, hostId, NOW);
      return {
        before,
        dropped: await plan(dropped.planId),
        kept: await plan(kept.planId),
      };
    });
    expect(out.before).toEqual({ publishedRating: 3, ratedReviewerCount: 5 });
    expect(out.dropped).toEqual({
      publishedRating: null,
      ratedReviewerCount: 4,
    });
    expect(out.kept).toEqual({ publishedRating: 5, ratedReviewerCount: 5 });
  });
});

describe("Recently reviewed", () => {
  it("a recompute with no new review, after an edit, leaves the order unchanged while ratingAggregatedAt moves", async () => {
    const out = await inRolledBackTransaction(async (tx) => {
      const older = await expert(tx);
      const newer = await expert(tx);
      const written = async (id: string, at: string) => {
        const { reviewId } = await oneToOne(tx, id, 4, paid);
        await tx.expertReview.update({
          where: { id: reviewId },
          data: { createdAt: new Date(at) },
        });
        return reviewId;
      };
      const olderReview = await written(older, "2026-12-10T00:00:00Z");
      await written(newer, "2026-12-20T00:00:00Z");
      await recomputeConsultantRating(tx, older, NOW);
      await recomputeConsultantRating(tx, newer, NOW);
      const order = async () =>
        (
          await tx.expertProfile.findMany({
            where: { id: { in: [older, newer] } },
            orderBy: orderByForSort("trending"),
            select: { id: true },
          })
        ).map((p) => p.id);
      const before = await order();
      await tx.expertReview.update({
        where: { id: olderReview },
        data: { rating: 2 },
      });
      const later = new Date(NOW.getTime() + 24 * HOUR_MS);
      await recomputeConsultantRating(tx, older, later);
      const stamped = await tx.expertProfile.findUniqueOrThrow({
        where: { id: older },
        select: { ratingAggregatedAt: true },
      });
      return { before, after: await order(), stamped, older, newer, later };
    });
    expect(out.before).toEqual([out.newer, out.older]);
    expect(out.after).toEqual([out.newer, out.older]);
    expect(out.stamped.ratingAggregatedAt).toEqual(out.later);
  });

  it("an expert with no counted review stays last after a later recompute moves their ratingAggregatedAt", async () => {
    const out = await inRolledBackTransaction(async (tx) => {
      const reviewed = await expert(tx);
      const unreviewed = await expert(tx);
      await oneToOne(tx, unreviewed, 5, { amountPaise: 0 });
      await oneToOne(tx, reviewed, 4, paid);
      await recomputeConsultantRating(tx, reviewed, NOW);
      await recomputeConsultantRating(
        tx,
        unreviewed,
        new Date(NOW.getTime() + 24 * HOUR_MS),
      );
      const order = await tx.expertProfile.findMany({
        where: { id: { in: [reviewed, unreviewed] } },
        orderBy: orderByForSort("trending"),
        select: { id: true },
      });
      return { order: order.map((p) => p.id), reviewed, unreviewed };
    });
    expect(out.order).toEqual([out.reviewed, out.unreviewed]);
  });
});

describe("collaborators", () => {
  it("an accepted co-presenter's own score does not move; the plan's score comes from the host's reviews", async () => {
    const out = await inRolledBackTransaction(async (tx) => {
      const hostId = await expert(tx);
      const presenterId = await expert(tx);
      const event = await webinarWithCoHost(tx, hostId, presenterId);
      for (let i = 0; i < 5; i++)
        await paidGroupReview(tx, hostId, event, await learner(tx), 4);
      await recomputeConsultantRating(tx, hostId, NOW);
      await recomputeConsultantRating(tx, presenterId, NOW);
      return {
        host: await personScore(tx, hostId),
        presenter: await personScore(tx, presenterId),
        plan: await tx.webinarPlan.findUniqueOrThrow({
          where: { id: event.planId },
          select: SCORE,
        }),
      };
    });
    expect(out).toEqual({
      host: { publishedRating: 4, ratedReviewerCount: 5 },
      presenter: { publishedRating: null, ratedReviewerCount: 0 },
      plan: { publishedRating: 4, ratedReviewerCount: 5 },
    });
  });
});

describe("the range CHECKs", () => {
  const cases = [
    ["ExpertProfile", "expert_profile_published_rating_range", 0],
    ["ExpertProfile", "expert_profile_published_rating_range", 6],
    ["WebinarPlan", "webinar_plan_published_rating_range", 0],
    ["WebinarPlan", "webinar_plan_published_rating_range", 6],
    ["ClassPlan", "class_plan_published_rating_range", 0],
    ["ClassPlan", "class_plan_published_rating_range", 6],
  ] as const;

  it.each(cases)(
    "%s refuses a published rating of %s",
    async (table, check, value) => {
      const error = await inRolledBackTransaction((tx) =>
        relaxedInsert(tx, table, { publishedRating: value }, check),
      ).catch((e: unknown) => e);
      expect(isCheckViolation(error)).toBe(true);
    },
  );
});

/** A host with `n` committed, paid consultations, each by a different client. */
async function paidClients(n: number) {
  const host = await seedHost();
  const bookings = [];
  for (let i = 0; i < n; i++) {
    const startsAt = futureAt(3 + i, 9);
    const window = { startsAt, endsAt: new Date(startsAt.getTime() + HOUR_MS) };
    const client = await seedConsultee();
    const booking = await seedOneToOne("consultation", host, client, window, {
      status: "APPROVED",
      isTentative: false,
      payment: { status: "SUCCEEDED", expiresAt: null },
    });
    bookings.push({ client, appointmentId: booking.appointmentId });
  }
  return { host, bookings };
}

/** A review and its recompute in one Serializable transaction with retry, as the review routes write them. */
function review(
  expertProfileId: string,
  booking: { client: { learnerProfileId: string }; appointmentId: string },
  beforeRecompute: () => Promise<void> = async () => {},
) {
  return withSerializableRetry(() =>
    prisma.$transaction(
      async (tx) => {
        await tx.expertReview.create({
          data: {
            rating: 5,
            expertProfileId,
            learnerProfileId: booking.client.learnerProfileId,
            appointmentId: booking.appointmentId,
            track: "ONE_TO_ONE",
          },
        });
        await beforeRecompute();
        await recomputeConsultantRating(tx, expertProfileId, NOW);
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
    ),
  );
}

describe("concurrent reviews", () => {
  it("two reviews committed at once on one expert both land in the score", async () => {
    const { host, bookings } = await paidClients(5);
    for (const booking of bookings.slice(0, 3))
      await review(host.expertProfileId, booking);
    const paused = gate();
    const first = review(host.expertProfileId, bookings[3], () =>
      paused.park(),
    );
    await paused.arrived;
    await review(host.expertProfileId, bookings[4]);
    paused.open();
    await first;
    const score = await prisma.expertProfile.findUniqueOrThrow({
      where: { id: host.expertProfileId },
      select: SCORE,
    });
    expect(score).toEqual({ publishedRating: 5, ratedReviewerCount: 5 });
  });
});
