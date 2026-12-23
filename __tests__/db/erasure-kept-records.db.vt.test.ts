/**
 * What an erasure keeps without the person, on real Postgres: call presence keeps its intervals
 * under a pseudonym, delivery events keep what deliverability needs and lose the address, a
 * review of an expert or a product keeps its star while its text, its past versions and the
 * reviewer's name go, and the person's own replies to reviews lose their text, also for a person
 * erased before these rules, whose pages are purged.
 */
import { beforeAll, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import "../fixtures/erasure-vendors-succeed.vt";
import prisma, { type Tx } from "../../lib/prisma";
import { newId } from "../../lib/ids/new-id";
import {
  publicReviewSelect,
  sanitisePublicReview,
} from "../../lib/data/review-public";
import { scrubUser } from "../../lib/compliance/erasure/scrub-user";
import {
  purgeDigitalProductSurfaces,
  purgeReviewSurfaces,
} from "../../lib/data/public-cache";
import { reviewerDisplayName } from "../../lib/digital-products/review-display";
import { clientOf, seedSubject } from "./erasure-harness";
import { relaxedInsert } from "./relaxed-insert-harness";
import { inRolledBackTransaction } from "./rollback-harness";
import { seedHost } from "./booking/harness";
import { seedConsultationRoom, type Room } from "./stream/harness-rooms.vt";

vi.mock("../../lib/data/public-cache", async () => ({
  ...(await vi.importActual<typeof import("../../lib/data/public-cache")>(
    "../../lib/data/public-cache",
  )),
  purgeReviewSurfaces: vi.fn(),
  purgeDigitalProductSurfaces: vi.fn(),
}));

const JOINED = new Date("2026-11-02T10:00:00Z");
const LEFT = new Date("2026-11-02T10:45:00Z");

/** One device's stay in a room's call. */
const presence = (tx: Tx, userId: string, room: Room) =>
  tx.meetingPresence.create({
    data: {
      meetingId: room.meetingId,
      appointmentOccurrenceId: room.occurrenceId,
      userId,
      userSessionId: randomUUID(),
      joinedAt: JOINED,
      leftAt: LEFT,
    },
  });

/** A room on an organisation's booking, as its seat report reads it. */
async function orgRoom(): Promise<Room> {
  const room = await seedConsultationRoom();
  const org = await prisma.organization.create({
    data: { name: "Database tier org", slug: `db-tier-${randomUUID()}` },
  });
  await prisma.meeting.update({
    where: { id: room.meetingId },
    data: { organizationId: org.id },
  });
  return room;
}

/** A review by `learnerProfileId` on `expertProfileId`, and one past version of its text. */
async function review(
  tx: Tx,
  learnerProfileId: string,
  expertProfileId: string,
  track: "ONE_TO_ONE" | "GROUP",
) {
  const id = newId();
  await relaxedInsert(tx, "ExpertReview", {
    id,
    learnerProfileId,
    expertProfileId,
    rating: 4,
    reviewDescription: "Asha here: it changed my career",
    track,
    ratingUnitId: track === "GROUP" ? `class:${randomUUID()}` : null,
    revisionNo: 2,
    isAnonymous: false,
    updatedAt: JOINED,
  });
  await relaxedInsert(tx, "ExpertReviewRevision", {
    reviewId: id,
    revisionNo: 1,
    rating: 5,
    reviewDescription: "Asha's first draft",
  });
  return id;
}

type Seeded = Awaited<ReturnType<typeof seedSubject>>;
type Host = Awaited<ReturnType<typeof seedHost>>;

/**
 * The person's review of somebody's product with a past version, and, as the expert and seller,
 * their reply to a learner's review and to two buyers' reviews of their product, one reply
 * removed by staff.
 */
async function seedProductReviewsAndReplies(
  tx: Tx,
  subject: Seeded,
  [host, coHost]: [Host, Host],
) {
  const product = await tx.digitalProduct.create({
    data: {
      title: "Host's guide",
      pricePaise: BigInt(0),
      slug: `db-tier-${randomUUID()}`,
      description: "A guide",
      category: "DOCUMENT",
      expertProfileId: host.expertProfileId,
    },
    select: { id: true },
  });
  const select = { id: true } as const;
  const own = await tx.digitalProductReview.create({
    data: {
      productId: product.id,
      buyerId: subject.user,
      rating: 4,
      body: "Asha: worth it",
      revisionNo: 2,
      revisions: { create: { revisionNo: 1, rating: 5, body: "Asha's take" } },
    },
    select,
  });
  const learner = await tx.learnerProfile.create({
    data: { userId: host.userId },
    select,
  });
  const repliedTo = await review(tx, learner.id, subject.expert, "ONE_TO_ONE");
  const reply = { replyBody: "Thank you, from Asha", repliedAt: JOINED };
  await tx.expertReview.update({ where: { id: repliedTo }, data: reply });
  const buyerReview = { body: "A buyer's words", rating: 3, ...reply };
  // The seller also reported this review, and staff settled the report.
  const live = await tx.digitalProductReview.create({
    data: {
      ...buyerReview,
      productId: subject.product,
      buyerId: host.userId,
      reportReason: "Asha says this buyer never opened the guide",
      reportedAt: JOINED,
      reportResolvedAt: LEFT,
    },
    select,
  });
  const removed = await tx.digitalProductReview.create({
    data: {
      ...buyerReview,
      productId: subject.product,
      buyerId: coHost.userId,
      replyRemovedAt: LEFT,
    },
    select,
  });
  return { own: own.id, repliedTo, live: live.id, removed: removed.id };
}

/** A delivery event as the Resend webhook stores it. */
const deliveryEvent = (
  tx: Tx,
  to: string,
  resendId: string,
  data: Record<string, unknown> = {},
) =>
  tx.emailEvent.create({
    data: {
      svixId: randomUUID(),
      resendId,
      type: "email.bounced",
      recipient: to,
      payload: {
        type: "email.bounced",
        created_at: "2026-11-02T10:00:00Z",
        data: {
          email_id: resendId,
          to: [to],
          from: "Familiarise <notifications@familiarise.test>",
          subject: "Your session with Asha",
          ...data,
        },
      },
    },
    select: { id: true },
  });

/** Erases a person with presence, mail and reviews, rolls it back, and returns what stayed. */
async function eraseAmidEverything() {
  const [host, coHost] = [await seedHost(), await seedHost()];
  const [room, orgMeeting] = [await seedConsultationRoom(), await orgRoom()];
  return inRolledBackTransaction(async (tx) => {
    const subject = await seedSubject(tx);
    const { email } = await tx.user.findUniqueOrThrow({
      where: { id: subject.user },
      select: { email: true },
    });
    await presence(tx, subject.user, room);
    await presence(tx, subject.user, orgMeeting);
    await presence(tx, subject.stranger, room);

    const bounce = { type: "Permanent", subType: "General", message: email };
    const bounced = await deliveryEvent(tx, email, `re_${randomUUID()}`, {
      bounce,
    });
    // A message sent to the address they had before, found through its outbox row.
    const oldAddress = `old-${email}`;
    const traced = `re_${randomUUID()}`;
    await tx.emailOutbox.create({
      data: {
        recipient: oldAddress,
        deliveryUserId: subject.user,
        subject: "Your booking, Asha",
        htmlBody: "<p>Hi Asha</p>",
        emailType: "DB_TIER_TEST",
        status: "SENT",
        resendId: traced,
      },
    });
    await deliveryEvent(tx, oldAddress, traced);
    const other = `${randomUUID()}@db-tier.example.invalid`;
    const untouched = await deliveryEvent(tx, other, `re_${randomUUID()}`);

    const oneToOne = await review(
      tx,
      subject.learner,
      host.expertProfileId,
      "ONE_TO_ONE",
    );
    // A group review is copied onto each co-host's profile; every copy is theirs.
    const copy = await review(
      tx,
      subject.learner,
      coHost.expertProfileId,
      "GROUP",
    );
    const replies = await seedProductReviewsAndReplies(tx, subject, [
      host,
      coHost,
    ]);
    await tx.$executeRawUnsafe(`SET LOCAL session_replication_role = origin`);

    await scrubUser(clientOf(tx), subject.user, { selfService: true });

    const addressHits = await tx.$queryRaw<{ count: number }[]>`
      SELECT count(*)::int AS count FROM "EmailEvent"
       WHERE "recipient" ILIKE ${`%${email}%`} OR "payload"::text ILIKE ${`%${email}%`}`;
    return {
      presences: await tx.meetingPresence.findMany({
        where: { userId: { in: [subject.user, subject.stranger] } },
        select: { userId: true },
      }),
      erasedPresences: await tx.meetingPresence.findMany({
        where: { userId: { startsWith: "erased:" }, joinedAt: JOINED },
        select: { userId: true, meetingId: true, leftAt: true },
      }),
      orgMeetingId: orgMeeting.meetingId,
      replies,
      productReviews: await tx.digitalProductReview.findMany({
        where: { id: { in: [replies.own, replies.live, replies.removed] } },
        select: {
          id: true,
          rating: true,
          body: true,
          replyBody: true,
          repliedAt: true,
          replyRemovedAt: true,
          reportReason: true,
          reportedAt: true,
          reportResolvedAt: true,
          buyer: { select: { name: true, erasedAt: true } },
          revisions: { select: { rating: true, body: true } },
        },
      }),
      repliedTo: await tx.expertReview.findUniqueOrThrow({
        where: { id: replies.repliedTo },
        select: {
          rating: true,
          reviewDescription: true,
          replyBody: true,
          repliedAt: true,
        },
      }),
      addressHits: addressHits[0].count,
      bounced: await tx.emailEvent.findUniqueOrThrow({
        where: { id: bounced.id },
        select: { recipient: true, payload: true, type: true },
      }),
      traced: await tx.emailOutbox.findFirstOrThrow({
        where: { resendId: traced },
        select: { recipient: true, subject: true, htmlBody: true },
      }),
      untouched: await tx.emailEvent.findUniqueOrThrow({
        where: { id: untouched.id },
        select: { recipient: true },
      }),
      other,
      reviews: await tx.expertReview.findMany({
        where: { id: { in: [oneToOne, copy] } },
        select: {
          ...publicReviewSelect,
          revisions: { select: { rating: true, reviewDescription: true } },
        },
      }),
    };
  });
}

let outcome: Awaited<ReturnType<typeof eraseAmidEverything>>;
beforeAll(async () => {
  outcome = await eraseAmidEverything();
}, 60_000);

it("keeps presence intervals, an organisation's meeting's too, under a pseudonym", () => {
  expect(outcome.presences).toHaveLength(1);
  expect(outcome.erasedPresences).toHaveLength(2);
  const [pseudonym] = new Set(outcome.erasedPresences.map((p) => p.userId));
  expect(pseudonym).toMatch(/^erased:[0-9a-f]{16}$/);
  expect(outcome.erasedPresences).toEqual(
    expect.arrayContaining([
      { userId: pseudonym, meetingId: outcome.orgMeetingId, leftAt: LEFT },
    ]),
  );
});

it("keeps delivery events' type, ids, time and bounce class, and no address", () => {
  expect(outcome.addressHits).toBe(0);
  expect(outcome.bounced.recipient).toMatch(/^erased:[0-9a-f]{16}$/);
  expect(outcome.bounced).toMatchObject({
    type: "email.bounced",
    payload: {
      type: "email.bounced",
      created_at: "2026-11-02T10:00:00Z",
      data: {
        email_id: expect.stringMatching(/^re_/),
        bounce: { type: "Permanent", subType: "General" },
      },
    },
  });
  expect(outcome.traced).toMatchObject({
    recipient: outcome.bounced.recipient,
    subject: expect.stringMatching(/^\[redacted/),
    htmlBody: expect.stringMatching(/^\[redacted/),
  });
  // Nothing of the message stays either: no subject, sender or bounce message.
  expect(JSON.stringify(outcome.bounced.payload)).not.toMatch(
    /Asha|familiarise\.test|db-tier/,
  );
  expect(outcome.untouched).toEqual({ recipient: outcome.other });
});

it("keeps a review's star; its text, past versions and reviewer go from the public card", () => {
  expect(outcome.reviews).toHaveLength(2);
  for (const row of outcome.reviews) {
    const { revisions, ...card } = row;
    expect(revisions).toEqual([{ rating: 5, reviewDescription: null }]);
    expect(sanitisePublicReview(card)).toMatchObject({
      rating: 4,
      reviewDescription: null,
      isAnonymous: true,
      learnerProfile: null,
      appointmentId: null,
      ratingUnitId: null,
    });
  }
});

/** One of the product reviews the case read back. */
function productReview(id: string) {
  const row = outcome.productReviews.find((r) => r.id === id);
  if (!row) throw new Error(`product review ${id} was not read`);
  return row;
}

it("keeps a product review's star; its text and past versions go, and it reads as from a deleted user", () => {
  const own = productReview(outcome.replies.own);
  expect(own).toMatchObject({
    rating: 4,
    body: null,
    revisions: [{ rating: 5, body: null }],
  });
  expect(reviewerDisplayName(own.buyer)).toBe("Deleted user");
});

it("clears the text of the person's own replies and leaves the reviews they answered whole", () => {
  expect(outcome.repliedTo).toEqual({
    rating: 4,
    reviewDescription: "Asha here: it changed my career",
    replyBody: null,
    repliedAt: null,
  });
  expect(productReview(outcome.replies.live)).toMatchObject({
    rating: 3,
    body: "A buyer's words",
    replyBody: null,
    repliedAt: null,
  });
  // A reply staff removed keeps the removal and when it was written, without its words.
  expect(productReview(outcome.replies.removed)).toMatchObject({
    body: "A buyer's words",
    replyBody: null,
    repliedAt: JOINED,
    replyRemovedAt: LEFT,
  });
});

it("erases the words of the seller's report on a review, and keeps that a report was made and settled", () => {
  expect(productReview(outcome.replies.live)).toMatchObject({
    rating: 3,
    body: "A buyer's words",
    reportReason: "[erased]",
    reportedAt: JOINED,
    reportResolvedAt: LEFT,
  });
});

it("scrubs the reviews and replies of a person erased before these rules, and purges the pages that show them", async () => {
  const [host, coHost] = [await seedHost(), await seedHost()];
  vi.mocked(purgeReviewSurfaces, { deep: true }).mockClear();
  vi.mocked(purgeDigitalProductSurfaces, { deep: true }).mockClear();
  const left = await inRolledBackTransaction(async (tx) => {
    const subject = await seedSubject(tx);
    const written = await review(
      tx,
      subject.learner,
      host.expertProfileId,
      "ONE_TO_ONE",
    );
    const replies = await seedProductReviewsAndReplies(tx, subject, [
      host,
      coHost,
    ]);
    await tx.$executeRawUnsafe(`SET LOCAL session_replication_role = origin`);
    // An erasure that ran before review text, replies and report reasons were scrubbed.
    await tx.user.update({
      where: { id: subject.user },
      data: {
        name: "Erased User legacy",
        erasedAt: JOINED,
        pseudonymousId: `legacy-${newId()}`,
      },
    });

    await scrubUser(clientOf(tx), subject.user);

    const [expertText, productTexts] = await Promise.all([
      tx.expertReview.findMany({
        where: { id: { in: [written, replies.repliedTo] } },
        select: { reviewDescription: true, replyBody: true, isAnonymous: true },
      }),
      tx.digitalProductReview.findMany({
        where: { id: { in: [replies.own, replies.live, replies.removed] } },
        select: { body: true, replyBody: true, reportReason: true },
      }),
    ]);
    return { written, expertText, productTexts };
  });

  expect(left.expertText).toEqual(
    expect.arrayContaining([
      { reviewDescription: null, replyBody: null, isAnonymous: true },
      {
        reviewDescription: "Asha here: it changed my career",
        replyBody: null,
        isAnonymous: false,
      },
    ]),
  );
  expect(left.productTexts).toEqual(
    expect.arrayContaining([
      { body: null, replyBody: null, reportReason: null },
      { body: "A buyer's words", replyBody: null, reportReason: "[erased]" },
      { body: "A buyer's words", replyBody: null, reportReason: null },
    ]),
  );
  expect(purgeReviewSurfaces).toHaveBeenCalled();
  expect(purgeDigitalProductSurfaces).toHaveBeenCalledWith(
    expect.objectContaining({ expertProfileId: host.expertProfileId }),
  );
});
