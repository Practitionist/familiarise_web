/**
 * What an erasure keeps without the person, on real Postgres: call presence keeps its intervals
 * under a pseudonym, delivery events keep what deliverability needs and lose the address, and a
 * review keeps its star while its text, its past versions and the reviewer's name go.
 */
import { randomUUID } from "node:crypto";
import "../fixtures/erasure-vendors-succeed";
import prisma, { type Tx } from "../../lib/prisma";
import { publicReviewSelect, sanitisePublicReview } from "../../lib/data/review-public";
import { scrubUser } from "../../lib/compliance/erasure/scrub-user";
import { clientOf, seedSubject } from "./erasure-harness";
import { relaxedInsert } from "./relaxed-insert-harness";
import { inRolledBackTransaction } from "./rollback-harness";
import { seedHost } from "./booking/harness";

const JOINED = new Date("2026-11-02T10:00:00Z");
const LEFT = new Date("2026-11-02T10:45:00Z");

/** One device's stay in a call; `meetingId` names an organisation's meeting when given. */
const presence = (tx: Tx, userId: string, meetingId = randomUUID()) =>
  relaxedInsert(tx, "MeetingPresence", {
    meetingId,
    appointmentOccurrenceId: randomUUID(),
    userId,
    userSessionId: randomUUID(),
    joinedAt: JOINED,
    leftAt: LEFT,
    updatedAt: JOINED,
  });

/** A review by `learnerProfileId` on `expertProfileId`, and one past version of its text. */
async function review(
  tx: Tx,
  learnerProfileId: string,
  expertProfileId: string,
  track: "ONE_TO_ONE" | "GROUP",
) {
  const id = randomUUID();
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

it("keeps presence, delivery events and reviews without the person", async () => {
  const [host, coHost] = [await seedHost(), await seedHost()];
  const outcome = await inRolledBackTransaction(async (tx) => {
    const subject = await seedSubject(tx);
    const { email } = await tx.user.findUniqueOrThrow({
      where: { id: subject.user },
      select: { email: true },
    });
    const orgMeeting = randomUUID();
    await relaxedInsert(tx, "Meeting", {
      id: orgMeeting,
      streamCallId: `db-tier-${orgMeeting}`,
      appointmentOccurrenceId: randomUUID(),
      organizationId: randomUUID(),
      updatedAt: JOINED,
    });
    await presence(tx, subject.user);
    await presence(tx, subject.user, orgMeeting);
    await presence(tx, subject.stranger);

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
      orgMeeting,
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

  // Presence: no row names them; their intervals stay, an organisation's meeting's too.
  expect(outcome.presences).toHaveLength(1);
  expect(outcome.erasedPresences).toHaveLength(2);
  const [pseudonym] = new Set(outcome.erasedPresences.map((p) => p.userId));
  expect(pseudonym).toMatch(/^erased:[0-9a-f]{16}$/);
  expect(outcome.erasedPresences).toEqual(
    expect.arrayContaining([
      { userId: pseudonym, meetingId: outcome.orgMeeting, leftAt: LEFT },
    ]),
  );

  // Delivery events: no address anywhere; the type, ids, time and bounce class stay.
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
  expect(outcome.untouched).toEqual({ recipient: outcome.other });

  // Reviews: the star stays, the text and its past versions go, and the public card names nobody.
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
}, 60_000);
