/**
 * A class or webinar page lists its plan's reviews on real rows, through the
 * profile's own reader filtered by plan: every run, newest first, no removed
 * review, the free or refunded tag, an anonymous review withheld from the list
 * until the plan has 5 counted reviewers and listed with no name after, nothing
 * attributed to a co-presenter. The expert's dashboard lists each own live
 * plan with its score; a co-presenter gets no line.
 */
import { describe, expect, it, vi } from "vitest";
vi.mock("server-only", () => ({}));

import { randomUUID } from "node:crypto";

import type { Tx } from "../../../lib/prisma";
import { recomputeConsultantRating } from "../../../lib/reviews";
import {
  readPublicReviewSummary,
  readPublicReviewsPage,
} from "../../../lib/data/expert-reviews";
import { readPlanReviews } from "../../../lib/data/plan-reviews";
import {
  consultantCardInclude,
  toConsultantCard,
} from "../../../lib/data/explore-experts";
import {
  planListWhere,
  publicExpertReviewsWhere,
} from "../../../lib/reviews-plan";
import { relaxedInsert } from "../relaxed-insert-harness";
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
      const plan = { kind: "webinar" as const, id: first.planId };
      const planScore = async () => {
        await recomputeConsultantRating(tx, hostId, NOW);
        return tx.webinarPlan.findUniqueOrThrow({
          where: { id: first.planId },
          select: { publishedRating: true, ratedReviewerCount: true },
        });
      };
      const atThree = await planScore();
      const fourth = await paidGroupReview(
        tx,
        hostId,
        first,
        await learner(tx),
        5,
      );
      const atFour = await planScore();
      const page = await readPlanReviews(tx, plan, atFour.ratedReviewerCount);
      const profile = await readPublicReviewsPage(tx, {
        expertProfileId: hostId,
      });
      await paidGroupReview(tx, hostId, second, await learner(tx), 5);
      const atFive = await planScore();
      const pageAtFive = await readPlanReviews(
        tx,
        plan,
        atFive.ratedReviewerCount,
      );
      return {
        ids: { a, b, removed, elsewhere, oneToOneId, fourth },
        refunded: refunded.reviewId,
        orgFunded: orgFunded.reviewId,
        erased: erased.reviewId,
        page,
        pageAtFive,
        profile,
        scores: { atThree, atFour, atFive },
        presenterList: await readPublicReviewsPage(tx, {
          expertProfileId: presenterId,
        }),
      };
    });
    const byId = new Map(out.page.firstPage.reviews.map((r) => [r.id, r]));
    // At 4 counted reviewers the erased (anonymous) review is withheld from the list; its star still counts.
    expect(new Set(byId.keys())).toEqual(
      new Set([
        out.ids.a,
        out.ids.b,
        out.refunded,
        out.orgFunded,
        out.ids.fourth,
      ]),
    );
    expect(out.page.withheld).toBe(1);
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
    // The expert's profile lists every review, the anonymous one included, whatever the plan's count.
    expect(out.profile.reviews.map((r) => r.id)).toContain(out.erased);

    // Voters: the two-run attendee (mean 4), the organisation-funded seat, the erased reviewer; not the refunded one.
    expect(out.scores.atThree).toEqual({
      publishedRating: null,
      ratedReviewerCount: 3,
    });
    expect(out.scores.atFour.ratedReviewerCount).toBe(4);
    // Below the gate the histogram counts only the listed reviews, so no subtraction gives the withheld rating.
    expect(out.page.summary.breakdown).toEqual({
      5: 2,
      4: 1,
      3: 1,
      2: 0,
      1: 1,
    });

    // From 5 counted reviewers the anonymous review is listed, with no name and no words.
    expect(out.scores.atFive.ratedReviewerCount).toBe(5);
    expect(out.pageAtFive.withheld).toBe(0);
    expect(out.pageAtFive.summary.breakdown).toEqual({
      5: 3,
      4: 2,
      3: 1,
      2: 0,
      1: 1,
    });
    expect(
      out.pageAtFive.firstPage.reviews.find((r) => r.id === out.erased),
    ).toMatchObject({
      learnerProfile: null,
      reviewDescription: null,
      rating: 4,
    });
    expect(out.presenterList.reviews).toEqual([]);
  });
});

describe("a plan page's paging while anonymous reviews are withheld", () => {
  it("pages 20 then 1 with no gap, never returns the anonymous review, and counts it only as withheld", async () => {
    const out = await inRolledBackTransaction(async (tx) => {
      const hostId = await expert(tx);
      const [run] = await planRuns(tx, hostId, "class", 1);
      const named: string[] = [];
      // Free seats: listed and tagged, never counted, so the plan stays below 5.
      for (let i = 0; i < 21; i++)
        named.push(
          await groupReview(tx, hostId, run, (await learner(tx)).id, 4),
        );
      const anonymous = await groupReview(
        tx,
        hostId,
        run,
        (await learner(tx)).id,
        1,
      );
      await tx.expertReview.update({
        where: { id: anonymous },
        data: { isAnonymous: true },
      });
      await recomputeConsultantRating(tx, hostId, NOW);
      const plan = { kind: "class" as const, id: run.planId };
      const { ratedReviewerCount } = await tx.classPlan.findUniqueOrThrow({
        where: { id: run.planId },
        select: { ratedReviewerCount: true },
      });
      const first = await readPlanReviews(tx, plan, ratedReviewerCount);
      const second = await readPublicReviewsPage(
        tx,
        planListWhere(plan, ratedReviewerCount),
        first.firstPage.nextCursor,
      );
      return { named, anonymous, ratedReviewerCount, first, second };
    });
    expect(out.ratedReviewerCount).toBe(0);
    const ids = [
      ...out.first.firstPage.reviews.map((r) => r.id),
      ...out.second.reviews.map((r) => r.id),
    ];
    expect(out.first.firstPage.reviews).toHaveLength(20);
    expect(out.second.reviews).toHaveLength(1);
    expect(out.second.nextCursor).toBeNull();
    expect(new Set(ids)).toEqual(new Set(out.named));
    expect(ids).not.toContain(out.anonymous);
    expect(out.first.withheld).toBe(1);
    expect(out.first.summary.breakdown).toEqual({
      5: 0,
      4: 21,
      3: 0,
      2: 0,
      1: 0,
    });
  });
});

type OneToOneKind = "consultation" | "mentorship" | "trial";

/** A paid 1:1 booking of a new learner on a consultation or mentorship plan (a trial hangs off a mentorship plan), and its review. */
async function oneToOnePlanReview(
  tx: Tx,
  hostId: string,
  kind: OneToOneKind,
  plan: {
    visibility: "PUBLIC" | "ORG_ONLY" | "ORG_AND_PUBLIC";
    archivedAt?: Date;
    organizationId?: string;
  },
  rating: number,
): Promise<string> {
  const who = await learner(tx);
  const planId = randomUUID();
  await relaxedInsert(
    tx,
    kind === "consultation" ? "ConsultationPlan" : "MentorshipPlan",
    { id: planId, expertProfileId: hostId, ...plan },
  );
  const appointmentId = randomUUID();
  if (kind === "trial") {
    await relaxedInsert(tx, "Appointment", { id: appointmentId });
    await relaxedInsert(tx, "Trial", {
      id: randomUUID(),
      mentorshipPlanId: planId,
      appointmentId,
    });
  } else {
    const bookingId = randomUUID();
    await relaxedInsert(
      tx,
      kind === "consultation" ? "Consultation" : "Mentorship",
      { id: bookingId, [`${kind}PlanId`]: planId },
    );
    await relaxedInsert(tx, "Appointment", {
      id: appointmentId,
      [`${kind}Id`]: bookingId,
    });
  }
  await pay(tx, who.userId, appointmentId, { amountPaise: PRICE });
  const reviewId = randomUUID();
  await relaxedInsert(tx, "ExpertReview", {
    id: reviewId,
    rating,
    expertProfileId: hostId,
    learnerProfileId: who.id,
    appointmentId,
    track: "ONE_TO_ONE",
  });
  return reviewId;
}

describe("an organisation-only plan's reviews on the expert's public readers", () => {
  it("of every plan type leave the expert's list, breakdown and count but keep counting in the score; an archived plan's review stays listed; a public 1:1 and a plan-less review are untouched", async () => {
    const out = await inRolledBackTransaction(async (tx) => {
      const hostId = await expert(tx);
      const [orgOnly] = await planRuns(tx, hostId, "webinar", 1);
      const [archived] = await planRuns(tx, hostId, "class", 1);
      const [open] = await planRuns(tx, hostId, "webinar", 1);
      await tx.webinarPlan.update({
        where: { id: orgOnly.planId },
        data: { visibility: "ORG_ONLY" },
      });
      await tx.classPlan.update({
        where: { id: archived.planId },
        data: { archivedAt: NOW },
      });
      const ids = {
        orgOnly: await paidGroupReview(
          tx,
          hostId,
          orgOnly,
          await learner(tx),
          1,
        ),
        archived: await paidGroupReview(
          tx,
          hostId,
          archived,
          await learner(tx),
          2,
        ),
        open: await paidGroupReview(tx, hostId, open, await learner(tx), 3),
        oneToOne: (await oneToOne(tx, hostId, 4, { amountPaise: PRICE }))
          .reviewId,
        planless: randomUUID(),
        orgOnlyConsultation: await oneToOnePlanReview(
          tx,
          hostId,
          "consultation",
          { visibility: "ORG_ONLY" },
          1,
        ),
        orgOnlyMentorship: await oneToOnePlanReview(
          tx,
          hostId,
          "mentorship",
          { visibility: "ORG_ONLY" },
          1,
        ),
        orgOnlyTrial: await oneToOnePlanReview(
          tx,
          hostId,
          "trial",
          { visibility: "ORG_ONLY" },
          1,
        ),
        archivedConsultation: await oneToOnePlanReview(
          tx,
          hostId,
          "consultation",
          { visibility: "PUBLIC", archivedAt: NOW },
          5,
        ),
      };
      await relaxedInsert(tx, "ExpertReview", {
        id: ids.planless,
        rating: 5,
        expertProfileId: hostId,
        learnerProfileId: (await learner(tx)).id,
        track: "ONE_TO_ONE",
      });
      await recomputeConsultantRating(tx, hostId, NOW);
      const where = publicExpertReviewsWhere({ expertProfileId: hostId });
      return {
        ids,
        list: await readPublicReviewsPage(tx, where),
        summary: await readPublicReviewSummary(tx, where),
        card: toConsultantCard(
          await tx.expertProfile.findUniqueOrThrow({
            where: { id: hostId },
            include: consultantCardInclude,
          }),
        ),
        count: await tx.expertReview.count({
          where: { AND: [where, { deletedAt: null }] },
        }),
        person: await tx.expertProfile.findUniqueOrThrow({
          where: { id: hostId },
          select: { ratedReviewerCount: true },
        }),
        memberPage: await readPlanReviews(
          tx,
          { kind: "webinar", id: orgOnly.planId },
          1,
        ),
      };
    });
    expect(new Set(out.list.reviews.map((r) => r.id))).toEqual(
      new Set([
        out.ids.archived,
        out.ids.open,
        out.ids.oneToOne,
        out.ids.planless,
        out.ids.archivedConsultation,
      ]),
    );
    expect(out.summary.breakdown).toEqual({ 5: 2, 4: 1, 3: 1, 2: 1, 1: 0 });
    expect(out.count).toBe(5);
    // The explore card's star sample is the same five, never an organisation-only 1.
    expect(
      (out.card.reviews ?? []).map((r) => r.rating).sort((x, y) => x - y),
    ).toEqual([2, 3, 4, 5, 5]);
    // Every paid reviewer counts, the four organisation-only ones (webinar, consultation, mentorship, trial) included; the plan-less review has no booking.
    expect(out.person.ratedReviewerCount).toBe(8);
    // Past the plan page's own gate a member still reads it.
    expect(out.memberPage.firstPage.reviews.map((r) => r.id)).toEqual([
      out.ids.orgOnly,
    ]);
  });
});

describe("an organisation's consultation plan turned organisation-only", () => {
  it("takes its review off the expert's public list and leaves the published score as it was", async () => {
    const out = await inRolledBackTransaction(async (tx) => {
      const hostId = await expert(tx);
      for (let i = 0; i < 4; i++)
        await oneToOne(tx, hostId, 5, { amountPaise: PRICE });
      const reviewId = await oneToOnePlanReview(
        tx,
        hostId,
        "consultation",
        { visibility: "ORG_AND_PUBLIC", organizationId: randomUUID() },
        1,
      );
      const read = async () => {
        await recomputeConsultantRating(tx, hostId, NOW);
        const list = await readPublicReviewsPage(
          tx,
          publicExpertReviewsWhere({ expertProfileId: hostId }),
        );
        return {
          listed: list.reviews.some((r) => r.id === reviewId),
          total: list.reviews.length,
          score: await tx.expertProfile.findUniqueOrThrow({
            where: { id: hostId },
            select: { publishedRating: true, ratedReviewerCount: true },
          }),
        };
      };
      const before = await read();
      await tx.consultationPlan.updateMany({
        where: { expertProfileId: hostId },
        data: { visibility: "ORG_ONLY" },
      });
      return { before, after: await read() };
    });
    expect(out.before).toMatchObject({
      listed: true,
      total: 5,
      score: { publishedRating: 4.2, ratedReviewerCount: 5 },
    });
    expect(out.after).toEqual({
      listed: false,
      total: 4,
      score: out.before.score,
    });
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
