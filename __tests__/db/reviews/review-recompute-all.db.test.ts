/** The bulk score recompute on real Postgres: what it writes, and that a dry run writes nothing. */
import { describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import prisma from "../../../lib/prisma";
import { recomputeAllExpertRatings } from "../../../lib/reviews-recompute";
import {
  futureAt,
  HOUR_MS,
  seedLearner,
  seedHost,
  seedOneToOne,
  type SeededHost,
} from "../booking/harness";
import { seedWebinar } from "../booking/harness-seats";

// Each reviewed session takes its own day, so one host never double-books.
let daysAgo = 20;

/** One learner's review of a held 1:1 they paid for, unless `paid` is false. */
async function review(
  host: SeededHost,
  rating: number,
  shape: { paid?: boolean; removed?: boolean } = {},
) {
  const buyer = await seedLearner();
  const startsAt = futureAt(-(daysAgo += 1), 9);
  const booking = await seedOneToOne(
    "consultation",
    host,
    buyer,
    { startsAt, endsAt: new Date(startsAt.getTime() + HOUR_MS) },
    {
      status: "COMPLETED",
      isTentative: false,
      completionStatus: "COMPLETED",
      ...(shape.paid === false ? {} : { payment: { status: "SUCCEEDED" } }),
    },
  );
  await prisma.expertReview.create({
    data: {
      rating,
      expertProfileId: host.expertProfileId,
      learnerProfileId: buyer.learnerProfileId,
      appointmentId: booking.appointmentId,
      track: "ONE_TO_ONE",
      ...(shape.removed ? { deletedAt: new Date(), removedBy: "AUTHOR" } : {}),
    },
  });
}

async function webinarReview(
  webinar: Awaited<ReturnType<typeof seedWebinar>>,
  rating: number,
) {
  const buyer = await seedLearner();
  await prisma.payment.create({
    data: {
      amountPaise: BigInt(50_000),
      originalAmountPaise: BigInt(50_000),
      paymentMethod: "CARD",
      paymentIntent: `order_dbtier_${randomUUID()}`,
      paymentGateway: "RAZORPAY",
      paymentStatus: "SUCCEEDED",
      userId: buyer.userId,
      appointmentId: webinar.appointmentId,
      legs: { create: [{ source: "CARD", amountPaise: BigInt(50_000) }] },
    },
  });
  await prisma.expertReview.create({
    data: {
      rating,
      expertProfileId: webinar.host.expertProfileId,
      learnerProfileId: buyer.learnerProfileId,
      appointmentId: webinar.appointmentId,
      track: "GROUP",
      ratingUnitId: `webinar:${webinar.webinarId}`,
    },
  });
}

const score = async (expertProfileId: string) => {
  const { publishedRating, ratedReviewerCount } =
    await prisma.expertProfile.findUniqueOrThrow({
      where: { id: expertProfileId },
    });
  return { publishedRating, ratedReviewerCount };
};

const planScore = async (planId: string) => {
  const { publishedRating, ratedReviewerCount } =
    await prisma.webinarPlan.findUniqueOrThrow({ where: { id: planId } });
  return { publishedRating, ratedReviewerCount };
};

describe("recomputing every expert's score", () => {
  it("previews without writing, then stores each expert's and plan's score from the counted reviews", async () => {
    const rated = await seedHost();
    for (const rating of [5, 4, 4, 3, 5]) await review(rated, rating);
    await review(rated, 1, { paid: false });
    await review(rated, 1, { removed: true });
    const few = await seedHost();
    await review(few, 5);
    await prisma.expertProfile.update({
      where: { id: few.expertProfileId },
      data: { publishedRating: 1, ratedReviewerCount: 99 },
    });
    const webinar = await seedWebinar();
    for (const rating of [2, 3, 3, 4, 4]) await webinarReview(webinar, rating);
    const ids = [rated, few, webinar.host].map((h) => h.expertProfileId);
    const before = await Promise.all(ids.map(score));

    const preview = await recomputeAllExpertRatings({ dryRun: true });

    expect(preview.recomputed).toBe(0);
    expect(preview.wouldChange).toBeGreaterThanOrEqual(3);
    expect(preview.failed).toEqual([]);
    expect(await Promise.all(ids.map(score))).toEqual(before);
    expect(await planScore(webinar.planId)).toEqual({
      publishedRating: null,
      ratedReviewerCount: 0,
    });

    const run = await recomputeAllExpertRatings();

    expect(run.failed).toEqual([]);
    expect(run.recomputed).toBe(run.profiles);
    expect(await Promise.all(ids.map(score))).toEqual([
      { publishedRating: 4.2, ratedReviewerCount: 5 },
      { publishedRating: null, ratedReviewerCount: 1 },
      { publishedRating: 3.2, ratedReviewerCount: 5 },
    ]);
    expect(await planScore(webinar.planId)).toEqual({
      publishedRating: 3.2,
      ratedReviewerCount: 5,
    });
    expect(
      (await recomputeAllExpertRatings({ dryRun: true })).wouldChange,
    ).toBe(0);
  });

  it("clears a published score once staff exclusion leaves too few reviewers", async () => {
    const host = await seedHost();
    for (let i = 0; i < 5; i++) await review(host, 4);
    await recomputeAllExpertRatings();
    expect(await score(host.expertProfileId)).toEqual({
      publishedRating: 4,
      ratedReviewerCount: 5,
    });

    const one = await prisma.expertReview.findFirstOrThrow({
      where: { expertProfileId: host.expertProfileId },
    });
    await prisma.expertReview.update({
      where: { id: one.id },
      data: { excludedFromAggregateAt: new Date() },
    });
    await recomputeAllExpertRatings();

    expect(await score(host.expertProfileId)).toEqual({
      publishedRating: null,
      ratedReviewerCount: 4,
    });
  });
});
