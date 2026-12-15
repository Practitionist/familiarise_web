/**
 * Which reviews count toward an expert's score, read through the real selects on
 * real rows: only an engagement charged above zero and not fully refunded counts;
 * a free or refunded one stays published with its tag. A host's group review is
 * not copied onto a co-presenter, and the data migration removes the copies that exist.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";

import type { Tx } from "../../../lib/prisma";
import { recomputeConsultantRating } from "../../../lib/reviews";
import {
  publicReviewSelect,
  sanitisePublicReviews,
} from "../../../lib/data/review-public";
import { inRolledBackTransaction } from "../rollback-harness";
import { relaxedInsert } from "../relaxed-insert-harness";

const NOW = new Date("2026-12-15T00:00:00Z");

const MIGRATION = readFileSync(
  join(
    __dirname,
    "../../../prisma/migrations/20261215120000_remove_co_presenter_review_copies/migration.sql",
  ),
  "utf8",
);

async function expert(tx: Tx): Promise<string> {
  const userId = randomUUID();
  const id = randomUUID();
  await relaxedInsert(tx, "User", { id: userId });
  await relaxedInsert(tx, "ExpertProfile", { id, userId });
  return id;
}

async function learner(tx: Tx): Promise<{ userId: string; id: string }> {
  const userId = randomUUID();
  const id = randomUUID();
  await relaxedInsert(tx, "User", { id: userId, name: "Reviewer" });
  await relaxedInsert(tx, "LearnerProfile", { id, userId });
  return { userId, id };
}

type Funding = {
  amountPaise?: number;
  listPaise?: number;
  intent?: string;
  legs?: { source: string; amountPaise: number }[];
  refundsPaise?: number[];
};

async function pay(
  tx: Tx,
  userId: string,
  appointmentId: string,
  f: Funding,
): Promise<void> {
  const id = randomUUID();
  const amount = f.amountPaise ?? 0;
  await relaxedInsert(tx, "Payment", {
    id,
    userId,
    appointmentId,
    amountPaise: amount,
    originalAmountPaise: f.listPaise ?? amount,
    paymentStatus: "SUCCEEDED",
    paymentIntent: f.intent ?? `order_${id}`,
  });
  for (const leg of f.legs ?? []) {
    await relaxedInsert(tx, "PaymentLeg", { paymentId: id, ...leg });
  }
  for (const refunded of f.refundsPaise ?? []) {
    await relaxedInsert(tx, "Refund", {
      paymentId: id,
      amountPaise: refunded,
      status: "SUCCEEDED",
      refundId: `rfnd_${randomUUID()}`,
    });
  }
}

/** A held 1:1 consultation for a new learner, its funding, and their review of `expertId`. */
async function oneToOne(
  tx: Tx,
  expertId: string,
  rating: number,
  funding: Funding | null,
): Promise<string> {
  const who = await learner(tx);
  const appointmentId = randomUUID();
  await relaxedInsert(tx, "Appointment", { id: appointmentId });
  if (funding) await pay(tx, who.userId, appointmentId, funding);
  const reviewId = randomUUID();
  await relaxedInsert(tx, "ExpertReview", {
    id: reviewId,
    rating,
    expertProfileId: expertId,
    learnerProfileId: who.id,
    appointmentId,
    track: "ONE_TO_ONE",
  });
  return reviewId;
}

async function scoreOf(tx: Tx, expertId: string) {
  await recomputeConsultantRating(tx, expertId, NOW);
  return tx.expertProfile.findUniqueOrThrow({
    where: { id: expertId },
    select: { publishedRatingOneToOne: true, ratedClientsOneToOne: true },
  });
}

const paid = { amountPaise: 100_000 };

describe("only a paid, not fully refunded engagement counts toward the score", () => {
  it("a free 1:1 review is visible and tagged, and absent from the average and the distinct-client gate", async () => {
    const out = await inRolledBackTransaction(async (tx) => {
      const expertId = await expert(tx);
      for (let i = 0; i < 5; i++) await oneToOne(tx, expertId, 5, paid);
      const freeId = await oneToOne(tx, expertId, 1, {
        amountPaise: 0,
        listPaise: 100_000,
        intent: `free_${randomUUID()}`,
      });
      const score = await scoreOf(tx, expertId);
      const rows = await tx.expertReview.findMany({
        relationLoadStrategy: "join",
        where: { expertProfileId: expertId, deletedAt: null },
        select: publicReviewSelect,
      });
      return { score, freeId, reviews: sanitisePublicReviews(rows) };
    });
    expect(out.score).toEqual({
      publishedRatingOneToOne: 5,
      ratedClientsOneToOne: 5,
    });
    const free = out.reviews.find((r) => r.id === out.freeId);
    expect(free?.engagement).toBe("FREE");
    expect(JSON.stringify(out.reviews)).not.toContain("amountPaise");
  });

  it("five free reviews publish no score", async () => {
    const score = await inRolledBackTransaction(async (tx) => {
      const expertId = await expert(tx);
      for (let i = 0; i < 5; i++) await oneToOne(tx, expertId, 5, null);
      return scoreOf(tx, expertId);
    });
    expect(score).toEqual({
      publishedRatingOneToOne: null,
      ratedClientsOneToOne: 0,
    });
  });

  it("paid, partly refunded, organisation-funded, credit-funded and licensed reviews count; a fully refunded one is tagged and does not", async () => {
    const out = await inRolledBackTransaction(async (tx) => {
      const expertId = await expert(tx);
      await oneToOne(tx, expertId, 4, paid);
      await oneToOne(tx, expertId, 4, { ...paid, refundsPaise: [40_000] });
      await oneToOne(tx, expertId, 4, {
        amountPaise: 100_000,
        intent: `org_${randomUUID()}`,
        legs: [{ source: "WALLET", amountPaise: 100_000 }],
      });
      await oneToOne(tx, expertId, 4, {
        amountPaise: 0,
        listPaise: 100_000,
        intent: `free_${randomUUID()}`,
        legs: [{ source: "REFERRAL_CREDIT", amountPaise: 100_000 }],
      });
      await oneToOne(tx, expertId, 4, {
        amountPaise: 0,
        listPaise: 100_000,
        intent: `org_${randomUUID()}`,
        legs: [{ source: "LICENSE", amountPaise: 0 }],
      });
      const refundedId = await oneToOne(tx, expertId, 1, {
        ...paid,
        refundsPaise: [60_000, 40_000],
      });
      const score = await scoreOf(tx, expertId);
      const refunded = await tx.expertReview.findMany({
        relationLoadStrategy: "join",
        where: { id: refundedId },
        select: publicReviewSelect,
      });
      return { score, refunded: sanitisePublicReviews(refunded)[0] };
    });
    expect(out.score).toEqual({
      publishedRatingOneToOne: 4,
      ratedClientsOneToOne: 5,
    });
    expect(out.refunded.engagement).toBe("REFUNDED");
  });
});

/** A webinar hosted by `hostId` with `presenterId` as an ACCEPTED co-host. */
async function webinarWithCoHost(tx: Tx, hostId: string, presenterId: string) {
  const planId = randomUUID();
  const webinarId = randomUUID();
  const appointmentId = randomUUID();
  await relaxedInsert(tx, "WebinarPlan", {
    id: planId,
    expertProfileId: hostId,
  });
  await relaxedInsert(tx, "Webinar", { id: webinarId, webinarPlanId: planId });
  await relaxedInsert(tx, "Collaborator", {
    expertProfileId: presenterId,
    webinarPlanId: planId,
    collaboratorType: "WEBINAR",
    role: "CO_HOST",
    tier: "PRESENTER",
    status: "ACCEPTED",
    revenueShareBps: 0,
  });
  await relaxedInsert(tx, "Appointment", { id: appointmentId, webinarId });
  return { appointmentId, unit: `webinar:${webinarId}` };
}

async function groupReview(
  tx: Tx,
  expertId: string,
  event: { appointmentId: string; unit: string },
  learnerProfileId: string,
): Promise<string> {
  const id = randomUUID();
  await relaxedInsert(tx, "ExpertReview", {
    id,
    rating: 5,
    expertProfileId: expertId,
    learnerProfileId,
    appointmentId: event.appointmentId,
    track: "GROUP",
    ratingUnitId: event.unit,
  });
  return id;
}

describe("a group review rates the event and its host only", () => {
  it("a host's group review creates nothing on a co-presenter's profile", async () => {
    const onPresenter = await inRolledBackTransaction(async (tx) => {
      const hostId = await expert(tx);
      const presenterId = await expert(tx);
      const event = await webinarWithCoHost(tx, hostId, presenterId);
      const who = await learner(tx);
      await pay(tx, who.userId, event.appointmentId, paid);
      await groupReview(tx, hostId, event, who.id);
      await recomputeConsultantRating(tx, hostId, NOW);
      return tx.expertReview.count({ where: { expertProfileId: presenterId } });
    });
    expect(onPresenter).toBe(0);
  });

  it("the data migration removes a copy with its revisions and keeps the host's own review and a reported copy", async () => {
    const left = await inRolledBackTransaction(async (tx) => {
      const hostId = await expert(tx);
      const presenterId = await expert(tx);
      const event = await webinarWithCoHost(tx, hostId, presenterId);
      const first = await learner(tx);
      const second = await learner(tx);
      const hostReview = await groupReview(tx, hostId, event, first.id);
      const copy = await groupReview(tx, presenterId, event, first.id);
      const reportedCopy = await groupReview(tx, presenterId, event, second.id);
      await relaxedInsert(tx, "ExpertReviewRevision", {
        reviewId: copy,
        revisionNo: 1,
        rating: 4,
      });
      await relaxedInsert(tx, "ModerationReport", {
        type: "REVIEW",
        reason: "spam",
        reviewId: reportedCopy,
      });
      // The migration runs with every trigger and cascade live.
      await tx.$executeRawUnsafe(`SET LOCAL session_replication_role = origin`);
      const remove = /DELETE FROM[\s\S]*?;/.exec(MIGRATION)?.[0];
      if (!remove) throw new Error("the migration has no DELETE");
      await tx.$executeRawUnsafe(remove);
      const reviews = await tx.expertReview.findMany({
        where: { id: { in: [hostReview, copy, reportedCopy] } },
        select: { id: true },
      });
      const revisions = await tx.expertReviewRevision.count({
        where: { reviewId: copy },
      });
      return {
        reviews: reviews.map((r) => r.id).sort(),
        expected: [hostReview, reportedCopy].sort(),
        revisions,
      };
    });
    expect(left.reviews).toEqual(left.expected);
    expect(left.revisions).toBe(0);
  });
});
