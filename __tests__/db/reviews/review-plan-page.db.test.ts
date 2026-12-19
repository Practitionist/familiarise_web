/**
 * A class or webinar page lists its plan's reviews on real rows, through the
 * profile's own reader filtered by plan: every run, newest first, no removed
 * review, the free or refunded tag, no name for an erased reviewer, nothing
 * attributed to a co-presenter. The expert's dashboard lists each own live
 * plan with its score; a co-presenter gets no line.
 */
jest.mock("server-only", () => ({}));

import { randomUUID } from "node:crypto";

import type { Tx } from "../../../lib/prisma";
import { recomputeConsultantRating } from "../../../lib/reviews";
import { readPublicReviewsPage } from "../../../lib/data/expert-reviews";
import { readPlanReviews } from "../../../lib/data/plan-reviews";
import { readOwnScores } from "../../../lib/reviews-inbox";
import { anonymiseOwnReviewsTx } from "../../../lib/compliance/erasure/kept-records";
import { inRolledBackTransaction } from "../rollback-harness";
import {
  acceptedCoHost,
  expert,
  groupReview,
  learner,
  oneToOne,
  paidGroupReview,
  pay,
  planRuns,
  settleRefund,
} from "./review-harness";

const NOW = new Date("2026-12-19T00:00:00Z");
const PRICE = 100_000;

/** A learner's seat on `event`, funded as given, and their review of `hostId`. */
async function fundedReview(
  tx: Tx,
  hostId: string,
  event: { appointmentId: string; unit: string },
  rating: number,
  funding: Parameters<typeof pay>[3],
) {
  const who = await learner(tx);
  const paymentId = await pay(tx, who.userId, event.appointmentId, funding);
  const reviewId = await groupReview(tx, hostId, event, who.id, rating);
  return { who, paymentId, reviewId };
}

describe("a webinar page's reviews", () => {
  it("lists every run's reviews of the plan and nothing else, tags a refunded one it does not count, names no erased reviewer, and attributes nothing to the co-presenter", async () => {
    const out = await inRolledBackTransaction(async (tx) => {
      const hostId = await expert(tx);
      const presenterId = await expert(tx);
      const [first, second] = await planRuns(tx, hostId, "webinar", 2);
      await acceptedCoHost(tx, presenterId, first.planId);
      const [otherPlan] = await planRuns(tx, hostId, "webinar", 1);

      const twoRuns = await learner(tx);
      const a = await paidGroupReview(tx, hostId, first, twoRuns, 5);
      const b = await paidGroupReview(tx, hostId, second, twoRuns, 3);
      const refunded = await fundedReview(tx, hostId, first, 1, {
        amountPaise: PRICE,
      });
      await settleRefund(tx, refunded.paymentId, PRICE);
      const orgFunded = await fundedReview(tx, hostId, second, 4, {
        amountPaise: PRICE,
        legs: [{ source: "WALLET", amountPaise: PRICE }],
      });
      const erased = await fundedReview(tx, hostId, second, 4, {
        amountPaise: PRICE,
      });
      await tx.expertReview.update({
        where: { id: erased.reviewId },
        data: { reviewDescription: "Words the erasure clears." },
      });
      await anonymiseOwnReviewsTx(tx, erased.who.userId);
      const removed = await paidGroupReview(
        tx,
        hostId,
        first,
        await learner(tx),
        2,
      );
      await tx.expertReview.update({
        where: { id: removed },
        data: { deletedAt: new Date(), removedBy: "MODERATION" },
      });
      const elsewhere = await paidGroupReview(
        tx,
        hostId,
        otherPlan,
        await learner(tx),
        5,
      );
      const { reviewId: oneToOneId } = await oneToOne(tx, hostId, 5, {
        amountPaise: PRICE,
      });
      await recomputeConsultantRating(tx, hostId, NOW);

      const page = await readPlanReviews(tx, {
        kind: "webinar",
        id: first.planId,
      });
      return {
        ids: { a, b, removed, elsewhere, oneToOneId },
        refunded: refunded.reviewId,
        orgFunded: orgFunded.reviewId,
        erased: erased.reviewId,
        page,
        plan: await tx.webinarPlan.findUniqueOrThrow({
          where: { id: first.planId },
          select: { publishedRating: true, ratedReviewerCount: true },
        }),
        presenterList: await readPublicReviewsPage(tx, {
          expertProfileId: presenterId,
        }),
      };
    });
    const byId = new Map(out.page.firstPage.reviews.map((r) => [r.id, r]));
    expect(new Set(byId.keys())).toEqual(
      new Set([out.ids.a, out.ids.b, out.refunded, out.orgFunded, out.erased]),
    );
    expect(out.page.firstPage.nextCursor).toBeNull();
    const times = out.page.firstPage.reviews.map((r) =>
      new Date(r.createdAt).getTime(),
    );
    expect(times).toEqual([...times].sort((x, y) => y - x));

    expect(byId.get(out.refunded)?.engagement).toBe("REFUNDED");
    expect(byId.get(out.orgFunded)?.engagement).toBeNull();
    expect(byId.get(out.ids.a)?.learnerProfile).toEqual({
      user: { name: "Reviewer" },
    });
    expect(byId.get(out.erased)).toMatchObject({
      learnerProfile: null,
      reviewDescription: null,
      rating: 4,
    });

    // Voters: the two-run attendee (mean 4), the organisation-funded seat, the erased reviewer; not the refunded one.
    expect(out.plan).toEqual({ publishedRating: null, ratedReviewerCount: 3 });
    expect(out.page.summary.breakdown).toEqual({
      5: 1,
      4: 2,
      3: 1,
      2: 0,
      1: 1,
    });
    expect(out.presenterList.reviews).toEqual([]);
  });
});

describe("the expert's per-plan score line", () => {
  it("lists the host's live webinar and class plans with their scores, not an archived one, and nothing for a co-presenter", async () => {
    const out = await inRolledBackTransaction(async (tx) => {
      const hostId = await expert(tx);
      const presenterId = await expert(tx);
      const [published] = await planRuns(tx, hostId, "class", 1);
      const [below] = await planRuns(tx, hostId, "webinar", 1);
      const [archived] = await planRuns(tx, hostId, "webinar", 1);
      await acceptedCoHost(tx, presenterId, below.planId);
      await tx.classPlan.update({
        where: { id: published.planId },
        data: { title: "Data storytelling" },
      });
      await tx.webinarPlan.update({
        where: { id: below.planId },
        data: { title: "Negotiation basics" },
      });
      await tx.webinarPlan.update({
        where: { id: archived.planId },
        data: { archivedAt: NOW },
      });
      for (let i = 0; i < 5; i++)
        await paidGroupReview(tx, hostId, published, await learner(tx), 4);
      for (let i = 0; i < 4; i++)
        await paidGroupReview(tx, hostId, below, await learner(tx), 5);
      await recomputeConsultantRating(tx, hostId, NOW);
      return {
        ids: {
          published: published.planId,
          below: below.planId,
          archived: archived.planId,
        },
        host: await readOwnScores(tx, hostId),
        presenter: await readOwnScores(tx, presenterId),
        missing: await readOwnScores(tx, randomUUID()),
      };
    });
    expect(out.host.plans).toEqual(
      expect.arrayContaining([
        {
          kind: "class",
          id: out.ids.published,
          title: "Data storytelling",
          publishedRating: 4,
          ratedReviewerCount: 5,
        },
        {
          kind: "webinar",
          id: out.ids.below,
          title: "Negotiation basics",
          publishedRating: null,
          ratedReviewerCount: 4,
        },
      ]),
    );
    expect(out.host.plans).toHaveLength(2);
    expect(out.host).toMatchObject({
      publishedRating: 4.44,
      ratedReviewerCount: 9,
    });
    expect(out.presenter.plans).toEqual([]);
    expect(out.missing).toEqual({
      publishedRating: null,
      ratedReviewerCount: 0,
      plans: [],
    });
  });
});
