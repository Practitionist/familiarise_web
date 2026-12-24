/**
 * Which reviews count toward an expert's score, read through the real selects on
 * real rows: only an engagement charged above zero and not fully refunded counts;
 * a free or refunded one stays published with its tag. A host's group review is
 * not copied onto a co-presenter, and the data migration removes the copies that exist.
 */
import { describe, expect, it } from "vitest";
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
import {
  expert,
  groupReview,
  learner,
  oneToOne,
  pay,
  webinarWithCoHost,
} from "./review-harness";

const NOW = new Date("2026-12-15T00:00:00Z");

const MIGRATION = readFileSync(
  join(
    __dirname,
    "../../../prisma/migrations/20261215120000_remove_co_presenter_review_copies/migration.sql",
  ),
  "utf8",
);

async function scoreOf(tx: Tx, expertId: string) {
  await recomputeConsultantRating(tx, expertId, NOW);
  return tx.expertProfile.findUniqueOrThrow({
    where: { id: expertId },
    select: { publishedRating: true, ratedReviewerCount: true },
  });
}

const paid = { amountPaise: 100_000 };

describe("only a paid, not fully refunded engagement counts toward the score", () => {
  it("a free 1:1 review is visible and tagged, and absent from the average and the distinct-reviewer gate", async () => {
    const out = await inRolledBackTransaction(async (tx) => {
      const expertId = await expert(tx);
      for (let i = 0; i < 5; i++) await oneToOne(tx, expertId, 5, paid);
      const { reviewId: freeId } = await oneToOne(tx, expertId, 1, {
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
      publishedRating: 5,
      ratedReviewerCount: 5,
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
      publishedRating: null,
      ratedReviewerCount: 0,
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
      const { reviewId: refundedId } = await oneToOne(tx, expertId, 1, {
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
      publishedRating: 4,
      ratedReviewerCount: 5,
    });
    expect(out.refunded.engagement).toBe("REFUNDED");
  });
});

describe("a chargeback lost or credits given back read as refunded", () => {
  it("tags both through the public select and leaves them out of the score", async () => {
    const out = await inRolledBackTransaction(async (tx) => {
      const expertId = await expert(tx);
      for (let i = 0; i < 5; i++) await oneToOne(tx, expertId, 4, paid);
      const { reviewId: chargebackId } = await oneToOne(tx, expertId, 1, {
        ...paid,
        lostDisputePaise: 100_000,
      });
      const { reviewId: creditsBackId } = await oneToOne(tx, expertId, 1, {
        amountPaise: 0,
        listPaise: 100_000,
        intent: `free_${randomUUID()}`,
        legs: [{ source: "REFERRAL_CREDIT", amountPaise: 100_000 }],
        creditsStillUsedPaise: 0,
      });
      const { reviewId: partlyBackId } = await oneToOne(tx, expertId, 4, {
        amountPaise: 0,
        listPaise: 100_000,
        intent: `free_${randomUUID()}`,
        legs: [{ source: "REFERRAL_CREDIT", amountPaise: 100_000 }],
        creditsStillUsedPaise: 40_000,
      });
      const score = await scoreOf(tx, expertId);
      const rows = await tx.expertReview.findMany({
        relationLoadStrategy: "join",
        where: { id: { in: [chargebackId, creditsBackId, partlyBackId] } },
        select: publicReviewSelect,
      });
      const tags = Object.fromEntries(
        sanitisePublicReviews(rows).map((r) => [r.id, r.engagement]),
      );
      return {
        score,
        tags: [tags[chargebackId], tags[creditsBackId], tags[partlyBackId]],
      };
    });
    expect(out.score).toEqual({
      publishedRating: 4,
      ratedReviewerCount: 6,
    });
    expect(out.tags).toEqual(["REFUNDED", "REFUNDED", null]);
  });
});

/** Runs the copy-cleanup migration's statements in the caller's transaction, with every trigger and cascade live. */
async function applyCopyCleanup(tx: Tx) {
  await tx.$executeRawUnsafe(`SET LOCAL session_replication_role = origin`);
  const body = MIGRATION.split(/^BEGIN;$/m)[1]?.split(/^COMMIT;$/m)[0] ?? "";
  const statements = body
    .split(/;\s*$/m)
    .map((statement) => statement.trim())
    .filter(Boolean);
  if (statements.length === 0) throw new Error("the migration has no body");
  for (const statement of statements) await tx.$executeRawUnsafe(statement);
}

describe("a group review rates the event and its host only", () => {
  it("a former host's reviews of an event whose plan moved still count for them and for the plan, and are listed", async () => {
    const out = await inRolledBackTransaction(async (tx) => {
      const formerHostId = await expert(tx);
      const hostId = await expert(tx);
      const presenterId = await expert(tx);
      const event = await webinarWithCoHost(tx, hostId, presenterId);
      for (let i = 0; i < 5; i++) {
        const who = await learner(tx);
        await pay(tx, who.userId, event.appointmentId, paid);
        await groupReview(tx, formerHostId, event, who.id);
      }
      await recomputeConsultantRating(tx, formerHostId, NOW);
      const scored = await tx.expertProfile.findUniqueOrThrow({
        where: { id: formerHostId },
        select: { ratedReviewerCount: true },
      });
      const plan = await tx.webinarPlan.findUniqueOrThrow({
        where: { id: event.planId },
        select: { publishedRating: true, ratedReviewerCount: true },
      });
      const rows = await tx.expertReview.findMany({
        relationLoadStrategy: "join",
        where: { expertProfileId: formerHostId, deletedAt: null },
        select: publicReviewSelect,
      });
      return {
        reviewers: scored.ratedReviewerCount,
        plan,
        listed: sanitisePublicReviews(rows).length,
      };
    });
    expect(out).toEqual({
      reviewers: 5,
      plan: { publishedRating: 5, ratedReviewerCount: 5 },
      listed: 5,
    });
  });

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

  it("the data migration deletes a proven copy, takes a reported copy out of every live read, and leaves a former host's review", async () => {
    const out = await inRolledBackTransaction(async (tx) => {
      const formerHostId = await expert(tx);
      const hostId = await expert(tx);
      const presenterId = await expert(tx);
      const event = await webinarWithCoHost(tx, hostId, presenterId);
      const first = await learner(tx);
      const second = await learner(tx);
      const third = await learner(tx);
      const hostReview = await groupReview(tx, hostId, event, first.id);
      const copy = await groupReview(tx, presenterId, event, first.id);
      await groupReview(tx, hostId, event, second.id);
      const reportedCopy = await groupReview(tx, presenterId, event, second.id);
      const formerHostReview = await groupReview(
        tx,
        formerHostId,
        event,
        third.id,
      );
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
      await applyCopyCleanup(tx);
      const rows = await tx.expertReview.findMany({
        where: {
          id: { in: [hostReview, copy, reportedCopy, formerHostReview] },
        },
        select: { id: true, deletedAt: true, removedBy: true },
      });
      const state = (id: string) => {
        const row = rows.find((r) => r.id === id);
        if (!row) return "deleted";
        return row.deletedAt ? `removed by ${row.removedBy}` : "live";
      };
      return {
        states: [hostReview, copy, reportedCopy, formerHostReview].map(state),
        revisions: await tx.expertReviewRevision.count({
          where: { reviewId: copy },
        }),
        reportStillNamesIt: await tx.moderationReport.count({
          where: { reviewId: reportedCopy },
        }),
      };
    });
    expect(out).toEqual({
      states: ["live", "deleted", "removed by MODERATION", "live"],
      revisions: 0,
      reportStillNamesIt: 1,
    });
  });
});
