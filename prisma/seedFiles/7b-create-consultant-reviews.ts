import { faker } from "@faker-js/faker";
import {
  PaymentMethod,
  PaymentStatus,
  type RatingCause,
  type ReviewTrack,
} from "@prisma/client";
import prisma from "../../lib/prisma";
import { trackForAppointment } from "../../lib/reviews";
import { recomputeAllConsultantRatings } from "../../lib/reviews-recompute";
import { UserWithProfiles } from "./1a-create-users";
import { buildSeedPaymentLegs } from "./8b-create-payments";

/**
 * One public review per (consultant, consultee) pair for 1:1 work and per
 * attendee per run for group work, plus one private CSAT row per held call.
 * Most group reviewers get their own paid seat, so some plan scores publish.
 * Ends by running the production recompute. Owns its tables: re-running replaces them.
 */

/** Share of group reviewers given a paid seat, so their review counts toward a score. */
const PAID_SEAT_SHARE = 0.7;

// Skewed toward 4–5 the way a real marketplace corpus is; a flat 1–5 makes every
// published score shrink to the midpoint and hides the design.
const RATING_WEIGHTS = [
  { value: 1, weight: 4 },
  { value: 2, weight: 5 },
  { value: 3, weight: 11 },
  { value: 4, weight: 30 },
  { value: 5, weight: 50 },
];

const LOW_SCORE_CAUSES: RatingCause[] = [
  "EXPERT",
  "EXPERT",
  "PLATFORM_TECHNICAL",
  "SCHEDULING",
  "CONTENT",
  "OTHER",
];

const pickRating = () =>
  faker.helpers.weightedArrayElement(RATING_WEIGHTS) as 1 | 2 | 3 | 4 | 5;

type HeldSlot = {
  slotId: string;
  appointmentId: string;
  /** The booking's organisation, copied onto feedback so the org rollup sees it. */
  organizationId: string | null;
  endsAt: Date;
  track: ReviewTrack;
  ratingUnitId: string | null;
  expertProfileId: string;
  userId: string;
  learnerProfileId: string | null;
  /** The webinar or class plan's price; null on a 1:1 booking. */
  seatPricePaise: number | null;
};

// Every past, uncancelled slot with the consultee who held it — the same shape
// `heldSlot` in lib/reviews.ts admits, minus the attendance arm that #1543 says
// never fires.
async function loadHeldSlots(now: Date): Promise<HeldSlot[]> {
  const appointments = await prisma.appointment.findMany({
    where: {
      occurrences: {
        some: {
          endsAt: { lt: now },
          completionStatus: { in: ["UNVERIFIED", "COMPLETED"] },
        },
      },
    },
    select: {
      id: true,
      webinarId: true,
      classId: true,
      organizationId: true,
      consultation: {
        select: {
          consultationPlan: {
            select: {
              expertProfileId: true,
              expertProfile: { select: { userId: true } },
            },
          },
        },
      },
      mentorship: {
        select: {
          mentorshipPlan: {
            select: {
              expertProfileId: true,
              expertProfile: { select: { userId: true } },
            },
          },
        },
      },
      webinar: {
        select: {
          webinarPlan: {
            select: {
              expertProfileId: true,
              pricePaise: true,
              expertProfile: { select: { userId: true } },
            },
          },
        },
      },
      class: {
        select: {
          classPlan: {
            select: {
              expertProfileId: true,
              pricePaise: true,
              expertProfile: { select: { userId: true } },
            },
          },
        },
      },
      occurrences: {
        where: {
          endsAt: { lt: now },
          completionStatus: { in: ["UNVERIFIED", "COMPLETED"] },
        },
        select: {
          id: true,
          endsAt: true,
        },
      },
      // #1554 — the roster is AppointmentParticipant; the consultant's own row
      // is filtered out below.
      participants: {
        where: { status: { in: ["HELD", "CONFIRMED", "ATTENDED"] } },
        select: {
          userId: true,
          user: { select: { learnerProfile: { select: { id: true } } } },
        },
      },
    },
  });

  const held: HeldSlot[] = [];
  for (const a of appointments) {
    const consultantProfileId =
      a.consultation?.consultationPlan?.expertProfileId ??
      a.mentorship?.mentorshipPlan?.expertProfileId ??
      a.webinar?.webinarPlan?.expertProfileId ??
      a.class?.classPlan?.expertProfileId ??
      null;
    if (!consultantProfileId) continue;
    // The roster holds the consultant too; `appointmentRaterRole` ranks them
    // PROVIDER, never LEARNER.
    const consultantUserId =
      a.consultation?.consultationPlan?.expertProfile?.userId ??
      a.mentorship?.mentorshipPlan?.expertProfile?.userId ??
      a.webinar?.webinarPlan?.expertProfile?.userId ??
      a.class?.classPlan?.expertProfile?.userId ??
      null;
    const track = trackForAppointment(a);
    const seatPrice =
      a.webinar?.webinarPlan?.pricePaise ?? a.class?.classPlan?.pricePaise;
    const ratingUnitId = a.webinarId
      ? `webinar:${a.webinarId}`
      : a.classId
        ? `class:${a.classId}`
        : null;
    for (const slot of a.occurrences) {
      if (!slot.endsAt) continue;
      for (const seat of a.participants) {
        if (seat.userId === consultantUserId) continue;
        held.push({
          slotId: slot.id,
          appointmentId: a.id,
          organizationId: a.organizationId,
          endsAt: slot.endsAt,
          track,
          ratingUnitId,
          expertProfileId: consultantProfileId,
          userId: seat.userId,
          learnerProfileId: seat.user.learnerProfile?.id ?? null,
          seatPricePaise: seatPrice === undefined ? null : Number(seatPrice),
        });
      }
    }
  }
  return held;
}

/** The reviewer's own settled seat payment, as checkout leaves it, unless they already hold one. */
async function payForSeat(h: HeldSlot): Promise<void> {
  if (!h.seatPricePaise || h.seatPricePaise <= 0) return;
  const paid = await prisma.payment.findFirst({
    where: {
      appointmentId: h.appointmentId,
      userId: h.userId,
      paymentStatus: PaymentStatus.SUCCEEDED,
      deletedAt: null,
    },
    select: { id: true },
  });
  if (paid) return;
  const paymentIntent = faker.string.uuid();
  const legs = buildSeedPaymentLegs(h.seatPricePaise, paymentIntent);
  const payment = await prisma.payment.create({
    data: {
      user: { connect: { id: h.userId } },
      appointment: { connect: { id: h.appointmentId } },
      amountPaise: h.seatPricePaise,
      originalAmountPaise: h.seatPricePaise,
      description: "Seat payment",
      paymentMethod: PaymentMethod.CARD,
      paymentIntent,
      paymentGateway: "RAZORPAY",
      paymentStatus: PaymentStatus.SUCCEEDED,
      legs: { create: legs },
    },
    select: { id: true },
  });
  await prisma.appointmentParticipant.updateMany({
    where: {
      appointmentId: h.appointmentId,
      userId: h.userId,
      paymentId: null,
    },
    data: { paymentId: payment.id },
  });
}

async function createReviews(held: HeldSlot[]): Promise<number> {
  const latestByPair = new Map<string, HeldSlot>();
  for (const h of held) {
    if (!h.learnerProfileId) continue;
    const key = h.ratingUnitId
      ? `${h.expertProfileId}:${h.learnerProfileId}:${h.track}:${h.ratingUnitId}`
      : `${h.expertProfileId}:${h.learnerProfileId}:${h.track}`;
    const prev = latestByPair.get(key);
    if (!prev || h.endsAt > prev.endsAt) latestByPair.set(key, h);
  }

  let created = 0;
  for (const h of latestByPair.values()) {
    if (
      h.track === "GROUP" &&
      faker.datatype.boolean({ probability: PAID_SEAT_SHARE })
    )
      await payForSeat(h);
    const rating = pickRating();
    const createdAt = faker.date.between({ from: h.endsAt, to: new Date() });
    const edited = faker.datatype.boolean({ probability: 0.1 });
    const replied = faker.datatype.boolean({ probability: 0.25 });
    const repliedAt = replied
      ? faker.date.between({ from: createdAt, to: new Date() })
      : null;

    const review = await prisma.expertReview.create({
      data: {
        rating,
        reviewDescription: faker.lorem.paragraph(),
        expertProfileId: h.expertProfileId,
        learnerProfileId: h.learnerProfileId!,
        appointmentId: h.appointmentId,
        track: h.track,
        ratingUnitId: h.ratingUnitId,
        ratedOccurrenceAt: h.endsAt,
        isAnonymous: faker.datatype.boolean({ probability: 0.2 }),
        ratingCause:
          rating <= 2 ? faker.helpers.arrayElement(LOW_SCORE_CAUSES) : null,
        replyBody: replied ? faker.lorem.sentences(2) : null,
        repliedAt,
        revisionNo: edited ? 2 : 1,
        editedAt: edited
          ? faker.date.between({ from: createdAt, to: new Date() })
          : null,
        createdAt,
      },
      select: { id: true, editedAt: true },
    });

    if (edited && review.editedAt) {
      await prisma.expertReviewRevision.create({
        data: {
          reviewId: review.id,
          revisionNo: 1,
          rating: pickRating(),
          reviewDescription: faker.lorem.paragraph(),
          supersededAt: review.editedAt,
          afterPublicReply: repliedAt !== null && review.editedAt > repliedAt,
        },
      });
    }
    created++;
  }
  return created;
}

async function createAppointmentFeedback(held: HeldSlot[]): Promise<number> {
  const seen = new Set<string>();
  const rows = [];
  for (const h of held) {
    const key = `${h.slotId}:${h.userId}`;
    const shouldInclude =
      h.organizationId !== null || faker.datatype.boolean({ probability: 0.5 });
    if (seen.has(key) || !shouldInclude) continue;
    seen.add(key);
    const rating = pickRating();
    rows.push({
      appointmentOccurrenceId: h.slotId,
      appointmentId: h.appointmentId,
      organizationId: h.organizationId,
      expertProfileId: h.expertProfileId,
      userId: h.userId,
      rating,
      comment: faker.datatype.boolean({ probability: 0.6 })
        ? faker.lorem.sentence()
        : null,
      raterRole: "LEARNER" as const,
      ratingCause:
        rating <= 2 ? faker.helpers.arrayElement(LOW_SCORE_CAUSES) : null,
      createdAt: faker.date.between({ from: h.endsAt, to: new Date() }),
    });
  }
  const { count } = await prisma.appointmentFeedback.createMany({ data: rows });
  return count;
}

export async function createConsultantReviews(consultants: UserWithProfiles[]) {
  console.log(`Creating consultant reviews and per-call feedback...`);
  const now = new Date();

  // #1551 — revisions are immutable while their review exists (the
  // review_revision_immutable trigger), so the reviews go first and the
  // Cascade FK takes the revisions with them.
  const seedProfileIds = consultants.flatMap((c) =>
    c.expertProfile ? [c.expertProfile.id] : [],
  );
  const held = (await loadHeldSlots(now)).filter((h) =>
    seedProfileIds.includes(h.expertProfileId),
  );
  await prisma.expertReview.deleteMany({
    where: { expertProfileId: { in: seedProfileIds } },
  });
  // Also by appointment: a row with a NULL consultantProfileId still holds the (appointment, occurrence, user) unique.
  await prisma.appointmentFeedback.deleteMany({
    where: {
      OR: [
        { expertProfileId: { in: seedProfileIds } },
        {
          appointmentId: { in: [...new Set(held.map((h) => h.appointmentId))] },
        },
      ],
    },
  });
  const reviews = await createReviews(held);
  const feedback = await createAppointmentFeedback(held);
  console.log(
    `Created ${reviews} consultant reviews and ${feedback} feedback rows from ${held.length} held slots across ${consultants.length} consultants`,
  );

  const result = await recomputeAllConsultantRatings({ now });
  const [published, webinarPlans, classPlans] = await Promise.all([
    prisma.expertProfile.count({ where: { publishedRating: { not: null } } }),
    prisma.webinarPlan.count({ where: { publishedRating: { not: null } } }),
    prisma.classPlan.count({ where: { publishedRating: { not: null } } }),
  ]);
  console.log(
    `Recomputed ${result.recomputed}/${result.profiles} profiles; ${published} experts, ${webinarPlans} webinars and ${classPlans} classes now publish a score` +
      (result.failed.length ? `; ${result.failed.length} FAILED` : ""),
  );
  if (result.failed.length) console.error(result.failed);
}
