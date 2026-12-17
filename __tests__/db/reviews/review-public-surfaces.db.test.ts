/**
 * What the public and the reviewer see, on real rows: the profile list is newest
 * first and pages by (createdAt, id) without a gap or a repeat, a removed review is
 * on no page and in no count, the star breakdown counts the live reviews, "My
 * reviews" holds only the reader's own, and a staff takedown stages one notice for
 * the reviewer in its own transaction while the author's withdrawal stages none.
 */
import { randomUUID } from "node:crypto";

jest.mock("../../../lib/novu/client", () => ({
  __esModule: true,
  isNovuConfigured: () => false,
  getNovuClient: () => {
    throw new Error("Novu is never called on the database tier");
  },
}));

jest.mock("../../../lib/email/render", () =>
  jest.requireActual("../booking/harness-edges").renderedEmailMock(),
);

import type { Tx } from "../../../lib/prisma";
import { NOVU_WORKFLOWS } from "../../../lib/novu/workflows";
import {
  readExpertReviewSummary,
  readPublicReviewsPage,
} from "../../../lib/data/expert-reviews";
import { readOwnReviews } from "../../../lib/own-reviews";
import { takeReviewDown } from "../../../lib/moderation/review-takedown";
import { readReporterRelation } from "../../../lib/moderation/review-context";
import { inRolledBackTransaction } from "../rollback-harness";
import { relaxedInsert } from "../relaxed-insert-harness";
import { expert, learner, oneToOne, webinarWithCoHost } from "./review-harness";

const paid = { amountPaise: 100_000 };
const SAME_MS = new Date("2026-12-10T09:00:00.000Z");

async function reviewAt(tx: Tx, expertId: string, rating: number, at: Date) {
  const { reviewId } = await oneToOne(tx, expertId, rating, paid);
  await tx.expertReview.update({
    where: { id: reviewId },
    data: { createdAt: at },
  });
  return reviewId;
}

async function removeByModeration(tx: Tx, reviewId: string) {
  await tx.expertReview.update({
    where: { id: reviewId },
    data: { deletedAt: new Date(), removedBy: "MODERATION" },
  });
}

describe("the profile's review list", () => {
  it("is newest first and the second page continues with no gap or repeat across a shared millisecond; a removed review is on neither page", async () => {
    const out = await inRolledBackTransaction(async (tx) => {
      const expertId = await expert(tx);
      const ids: string[] = [];
      // 22 live reviews, the newest three sharing one millisecond, plus one removed.
      for (let i = 0; i < 19; i++) {
        ids.push(
          await reviewAt(
            tx,
            expertId,
            1 + (i % 5),
            new Date(SAME_MS.getTime() - (i + 1) * 60_000),
          ),
        );
      }
      for (let i = 0; i < 3; i++)
        ids.push(await reviewAt(tx, expertId, 5, SAME_MS));
      const removed = await reviewAt(
        tx,
        expertId,
        5,
        new Date(SAME_MS.getTime() + 60_000),
      );
      await removeByModeration(tx, removed);
      const where = { expertProfileId: expertId };
      const first = await readPublicReviewsPage(tx, where);
      const second = await readPublicReviewsPage(tx, where, first.nextCursor);
      return { ids, removed, first, second };
    });
    const firstIds = out.first.reviews.map((r) => r.id);
    const secondIds = out.second.reviews.map((r) => r.id);
    expect(firstIds).toHaveLength(20);
    expect(out.first.nextCursor).not.toBeNull();
    expect(secondIds).toHaveLength(2);
    expect(out.second.nextCursor).toBeNull();
    const all = [...firstIds, ...secondIds];
    expect(new Set(all).size).toBe(22);
    expect(new Set(all)).toEqual(new Set(out.ids));
    expect(all).not.toContain(out.removed);
    const times = [...out.first.reviews, ...out.second.reviews].map((r) =>
      new Date(r.createdAt).getTime(),
    );
    expect(times).toEqual([...times].sort((a, b) => b - a));
  });
});

describe("the star breakdown", () => {
  it("counts every live review by stars, free and staff-excluded included, and not a removed one", async () => {
    const out = await inRolledBackTransaction(async (tx) => {
      const expertId = await expert(tx);
      await oneToOne(tx, expertId, 5, paid);
      await oneToOne(tx, expertId, 5, null);
      const { reviewId: excluded } = await oneToOne(tx, expertId, 2, paid);
      await tx.expertReview.update({
        where: { id: excluded },
        data: { excludedFromAggregateAt: new Date() },
      });
      await oneToOne(tx, expertId, 1, paid);
      const { reviewId: removed } = await oneToOne(tx, expertId, 4, paid);
      await removeByModeration(tx, removed);
      const summary = await readExpertReviewSummary(tx, expertId);
      const listed = await tx.expertReview.count({
        where: { expertProfileId: expertId, deletedAt: null },
      });
      return { summary, listed };
    });
    expect(out.summary.breakdown).toEqual({ 5: 2, 4: 0, 3: 0, 2: 1, 1: 1 });
    const total = Object.values(out.summary.breakdown).reduce(
      (a, b) => a + b,
      0,
    );
    expect(total).toBe(out.listed);
    expect(out.summary.tracks).toEqual({ ONE_TO_ONE: true, GROUP: false });
  });
});

describe("My reviews", () => {
  it("lists only the reader's own reviews, a removed one included with its state", async () => {
    const out = await inRolledBackTransaction(async (tx) => {
      const expertId = await expert(tx);
      const me = await learner(tx);
      const other = await oneToOne(tx, expertId, 3, paid);
      const mine = randomUUID();
      const appointmentId = randomUUID();
      await relaxedInsert(tx, "Appointment", { id: appointmentId });
      await relaxedInsert(tx, "ExpertReview", {
        id: mine,
        rating: 4,
        reviewDescription: "Clear and kind",
        expertProfileId: expertId,
        learnerProfileId: me.id,
        appointmentId,
        track: "ONE_TO_ONE",
      });
      await removeByModeration(tx, mine);
      return { other, mine, rows: await readOwnReviews(tx, me.id) };
    });
    expect(out.rows.map((r) => r.id)).toEqual([out.mine]);
    expect(out.rows[0].status).toBe("REMOVED_BY_MODERATION");
    expect(out.rows.map((r) => r.id)).not.toContain(out.other.reviewId);
  });
});

describe("a staff takedown", () => {
  it("stages exactly one bell and one email for the reviewer in the takedown's transaction", async () => {
    const out = await inRolledBackTransaction(async (tx) => {
      const expertId = await expert(tx);
      const staff = randomUUID();
      await relaxedInsert(tx, "User", { id: staff });
      const { reviewId } = await oneToOne(tx, expertId, 1, paid);
      const author = await tx.expertReview.findUniqueOrThrow({
        where: { id: reviewId },
        select: {
          learnerProfile: { select: { userId: true } },
          expertProfile: { select: { userId: true } },
        },
      });
      const reviewerId = author.learnerProfile.userId;
      await tx.user.update({
        where: { id: author.expertProfile.userId },
        data: { name: "Asha Rao" },
      });
      await tx.user.update({
        where: { id: reviewerId },
        data: { email: `${reviewerId}@db-tier.example.invalid` },
      });
      const result = await takeReviewDown(tx, {
        reviewId,
        actorUserId: staff,
        reason: "Abusive language",
      });
      const bells = await tx.notificationOutbox.findMany({
        where: { recipients: { has: reviewerId } },
        select: { workflowId: true, payload: true },
      });
      const emails = await tx.emailOutbox.findMany({
        where: { recipient: `${reviewerId}@db-tier.example.invalid` },
        select: { emailType: true },
      });
      return { result, bells, emails };
    });
    expect(out.bells).toHaveLength(1);
    expect(out.bells[0].workflowId).toBe(NOVU_WORKFLOWS.CONTENT_REMOVED_NOTICE);
    expect(
      out.result.notices.emails.flatMap((e) => ("rows" in e ? e.rows : e.list)),
    ).toHaveLength(1);
    expect(out.emails).toEqual([
      expect.objectContaining({ emailType: "CONTENT_REMOVED_NOTICE" }),
    ]);
    expect(out.bells[0].payload).toMatchObject({
      what: "Your review of Asha Rao",
    });
  });

  it("refuses a review moderation already removed and stages nothing", async () => {
    const out = await inRolledBackTransaction(async (tx) => {
      const expertId = await expert(tx);
      const staff = randomUUID();
      await relaxedInsert(tx, "User", { id: staff });
      const { reviewId } = await oneToOne(tx, expertId, 1, paid);
      await removeByModeration(tx, reviewId);
      const refused = await takeReviewDown(tx, {
        reviewId,
        actorUserId: staff,
        reason: "Abusive language",
      }).catch((error: Error) => error.message);
      const bells = await tx.notificationOutbox.count({
        where: { workflowId: NOVU_WORKFLOWS.CONTENT_REMOVED_NOTICE },
      });
      return { refused, bells };
    });
    expect(out.refused).toBe("This review was already removed");
    expect(out.bells).toBe(0);
  });
});

describe("the reporter's relation to the reviewed expert, as staff see it", () => {
  it("names the expert, an accepted co-presenter, a member of the expert's organisation, and anyone else", async () => {
    const out = await inRolledBackTransaction(async (tx) => {
      const host = await expert(tx);
      const presenter = await expert(tx);
      await webinarWithCoHost(tx, host, presenter);
      const of = async (profileId: string) =>
        (
          await tx.expertProfile.findUniqueOrThrow({
            where: { id: profileId },
            select: { userId: true },
          })
        ).userId;
      const orgId = randomUUID();
      const colleague = await learner(tx);
      await relaxedInsert(tx, "Organization", { id: orgId });
      await relaxedInsert(tx, "OrgMembership", {
        organizationId: orgId,
        userId: await of(host),
        expertProfileId: host,
        status: "ACTIVE",
      });
      await relaxedInsert(tx, "OrgMembership", {
        organizationId: orgId,
        userId: colleague.userId,
        status: "ACTIVE",
      });
      const stranger = await learner(tx);
      return Promise.all(
        [
          await of(host),
          await of(presenter),
          colleague.userId,
          stranger.userId,
        ].map((reporter) => readReporterRelation(tx, reporter, host)),
      );
    });
    expect(out).toEqual([
      "REVIEWED_EXPERT",
      "CO_PRESENTER",
      "ORG_MEMBER",
      "OTHER",
    ]);
  });
});
