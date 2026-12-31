import "server-only";

import {
  LIVE_CLASS_COLLABORATOR,
  LIVE_WEBINAR_COLLABORATOR,
} from "@/lib/collaborators/live-plan";
import type { Prisma } from "@prisma/client";

import prisma from "@/lib/prisma";
import { PERSONAL_PLAN_HOST } from "@/lib/api/scope/parse";
import {
  MAKEUP_WINDOW_DAYS,
  OPEN_WEBINAR_ABSENCE,
  UNSETTLED_MISS,
  makeUpWindowStart,
  newDateWindow,
  webinarAbsenceDueWhere,
} from "@/lib/booking/misses";
import { minSeatsAnswerBy } from "@/lib/booking/min-seats-rules";
import { answerableBy, countRequestsToAnswer } from "@/lib/data/needs-you";
import { countReviewsNeedingReply } from "@/lib/reviews-needs-reply";
import { SUPPORT_NAME } from "@/lib/appointments/move-side";

/**
 * The expert Home's "Needs you" strip: only what is blocked
 * on this expert, each with one next click. Attestation is gone (the record
 * decides outcomes); owed make-ups and reschedule replies took its place.
 * Reads run in sequence under PG_POOL_MAX=1.
 */

export interface ExpertNeedsYou {
  /** The Requests badge's own number: rows waiting on this expert's answer. */
  requestsToAnswer: number;
  /** A learner proposed new times and waits on this expert. */
  rescheduleReplies: { appointmentId: string; counterpartName: string }[];
  /** #1569 — a host-cancelled or voided class session with no make-up yet. */
  owedMakeUps: {
    appointmentId: string;
    occurrenceId: string;
    title: string;
    /** Made up and HELD by this instant, or every seat is refunded one unit. */
    deadline: string;
  }[];
  /** A webinar this expert confirmedly missed, with days left to set its new date. */
  missedWebinars: { appointmentId: string; title: string; deadline: string }[];
  /** Webinars and classes below this expert's own minimum, waiting for them to decide. */
  shortGroups: { appointmentId: string; title: string; deadline: string }[];
  /** Learner uploads waiting on this expert's review. */
  documentsAwaitingReview: number;
  /** Collaboration invitations this expert has not answered. */
  collabInvites: number;
  /** Live reviews with no reply from this expert. */
  reviewsToReply: number;
}

const DAY_MS = 86_400_000;
const LIST_TAKE = 5;

/** 1:1 and mentorship bookings on this expert's plans no org hosts (sponsor-tagged included). */
const personalOneToOne = (
  expertProfileId: string,
): Prisma.AppointmentWhereInput => ({
  OR: [
    {
      consultation: {
        consultationPlan: {
          expertProfileId,
          ...PERSONAL_PLAN_HOST,
        },
      },
    },
    {
      mentorship: {
        mentorshipPlan: {
          expertProfileId,
          ...PERSONAL_PLAN_HOST,
        },
      },
    },
  ],
});

async function readRescheduleReplies(expertProfileId: string, now: Date) {
  const rows = await prisma.rescheduleRequest.findMany({
    where: {
      // Propose → accept or decline is the whole flow; the only open status.
      status: "PENDING_REVIEW",
      ...answerableBy(now),
      initiatorRole: { in: ["LEARNER", "OPERATOR"] },
      appointment: personalOneToOne(expertProfileId),
    },
    orderBy: { createdAt: "asc" },
    take: LIST_TAKE,
    select: {
      appointmentId: true,
      initiatorRole: true,
      initiatedBy: { select: { name: true } },
    },
    relationLoadStrategy: "join",
  });
  return rows.map((r) => ({
    appointmentId: r.appointmentId,
    counterpartName:
      r.initiatorRole === "OPERATOR"
        ? SUPPORT_NAME
        : (r.initiatedBy?.name ?? "A learner"),
  }));
}

/**
 * The same pairing the class detail uses (ClassSessionControls): a miss is
 * owed until a live occurrence with its ordinal exists or the sweep settles
 * its seats; the window runs 14 days from the miss, or from the confirmation
 * of a void whose verdict waited for one (not owed until then).
 */
async function readOwedMakeUps(expertProfileId: string, now: Date) {
  const misses = await prisma.appointmentOccurrence.findMany({
    where: {
      ...UNSETTLED_MISS,
      appointment: {
        class: {
          classPlan: {
            expertProfileId,
            ...PERSONAL_PLAN_HOST,
          },
        },
      },
    },
    orderBy: { startsAt: "asc" },
    take: 20,
    select: {
      id: true,
      appointmentId: true,
      ordinal: true,
      hostCancelledAt: true,
      voidedAt: true,
      outcome: true,
      outcomeConfirmedAt: true,
      appointment: {
        select: {
          class: { select: { classPlan: { select: { title: true } } } },
        },
      },
    },
    relationLoadStrategy: "join",
  });
  if (misses.length === 0) return [];

  const madeUp = await prisma.appointmentOccurrence.findMany({
    where: {
      appointmentId: { in: misses.map((m) => m.appointmentId) },
      id: { notIn: misses.map((m) => m.id) },
      deletedAt: null,
      completionStatus: { notIn: ["CANCELLED", "RESCHEDULED", "VOIDED"] },
    },
    select: { appointmentId: true, ordinal: true },
  });
  const covered = new Set(madeUp.map((o) => `${o.appointmentId}:${o.ordinal}`));

  return misses
    .flatMap((miss) => {
      const at = makeUpWindowStart(miss);
      if (!at || covered.has(`${miss.appointmentId}:${miss.ordinal}`))
        return [];
      const deadline = new Date(at.getTime() + MAKEUP_WINDOW_DAYS * DAY_MS);
      if (deadline <= now) return [];
      return [
        {
          appointmentId: miss.appointmentId,
          occurrenceId: miss.id,
          title: miss.appointment.class?.classPlan.title ?? "Class session",
          deadline: deadline.toISOString(),
        },
      ];
    })
    .slice(0, LIST_TAKE);
}

/** Missed webinars whose host may still set a new date; one that already had its new date waits for nothing. */
async function readMissedWebinars(expertProfileId: string, now: Date) {
  const missed = await prisma.appointmentOccurrence.findMany({
    where: {
      ...OPEN_WEBINAR_ABSENCE,
      NOT: webinarAbsenceDueWhere(now),
      appointment: {
        webinar: {
          status: "SCHEDULED",
          webinarPlan: { expertProfileId, ...PERSONAL_PLAN_HOST },
        },
      },
    },
    orderBy: { outcomeConfirmedAt: "asc" },
    take: LIST_TAKE,
    select: {
      appointmentId: true,
      outcomeConfirmedAt: true,
      appointment: {
        select: {
          webinar: { select: { webinarPlan: { select: { title: true } } } },
        },
      },
    },
    relationLoadStrategy: "join",
  });
  return missed.flatMap((row) =>
    row.outcomeConfirmedAt
      ? [
          {
            appointmentId: row.appointmentId,
            title: row.appointment.webinar?.webinarPlan.title ?? "Webinar",
            deadline: newDateWindow(
              row.outcomeConfirmedAt,
            ).offerBy.toISOString(),
          },
        ]
      : [],
  );
}

/** Events the minimum-group job asked this expert about and nobody has settled. */
async function readShortGroups(expertProfileId: string, now: Date) {
  const asked = {
    status: "SCHEDULED",
    minSeatsConfirmedAt: null,
    minSeatsAskedFor: { gt: now },
  } as const;
  const plan = { expertProfileId, ...PERSONAL_PLAN_HOST };
  const rows = await prisma.appointment.findMany({
    where: {
      deletedAt: null,
      OR: [
        { webinar: { ...asked, webinarPlan: plan } },
        { class: { ...asked, classPlan: plan } },
      ],
    },
    orderBy: { id: "asc" },
    take: LIST_TAKE,
    select: {
      id: true,
      webinar: {
        select: {
          minSeatsAskedFor: true,
          webinarPlan: { select: { title: true } },
        },
      },
      class: {
        select: {
          minSeatsAskedFor: true,
          classPlan: { select: { title: true } },
        },
      },
    },
    relationLoadStrategy: "join",
  });
  return rows.flatMap((row) => {
    const askedFor = (row.webinar ?? row.class)?.minSeatsAskedFor;
    const title = row.webinar?.webinarPlan.title ?? row.class?.classPlan.title;
    if (!askedFor || !title) return [];
    return [
      {
        appointmentId: row.id,
        title,
        deadline: minSeatsAnswerBy(askedFor).toISOString(),
      },
    ];
  });
}

export async function readExpertNeedsYou(
  expertProfileId: string,
  now: Date = new Date(),
): Promise<ExpertNeedsYou> {
  const requestsToAnswer = await countRequestsToAnswer({
    expertProfileId,
  });
  const rescheduleReplies = await readRescheduleReplies(expertProfileId, now);
  const owedMakeUps = await readOwedMakeUps(expertProfileId, now);
  const missedWebinars = await readMissedWebinars(expertProfileId, now);
  const shortGroups = await readShortGroups(expertProfileId, now);
  const documentsAwaitingReview = await prisma.appointmentDocument.count({
    where: {
      deletedAt: null,
      uploadedByRole: "LEARNER",
      reviewStatus: "PENDING",
      appointment: personalOneToOne(expertProfileId),
    },
  });
  // Same live-plan predicate as the Collaborations page, so the count matches what Respond opens.
  const collabInvites = await prisma.collaborator.count({
    where: {
      expertProfileId,
      status: "PENDING",
      OR: [LIVE_WEBINAR_COLLABORATOR, LIVE_CLASS_COLLABORATOR],
    },
  });
  const reviewsToReply = await countReviewsNeedingReply(expertProfileId);
  return {
    requestsToAnswer,
    rescheduleReplies,
    owedMakeUps,
    missedWebinars,
    shortGroups,
    documentsAwaitingReview,
    collabInvites,
    reviewsToReply,
  };
}

/** Every booking arm this expert delivers, personal or org-funded. */
const deliveredBy = (
  expertProfileId: string,
): Prisma.AppointmentWhereInput => ({
  OR: [
    {
      consultation: {
        consultationPlan: { expertProfileId },
      },
    },
    {
      mentorship: { mentorshipPlan: { expertProfileId } },
    },
    { webinar: { webinarPlan: { expertProfileId } } },
    { class: { classPlan: { expertProfileId } } },
  ],
});

/** #1527 — Home's "This month" card and its one milestone line; no engine. */
export async function readSessionsDelivered(
  expertProfileId: string,
  startOfMonth: Date,
): Promise<{ thisMonth: number; lifetime: number }> {
  const where: Prisma.AppointmentOccurrenceWhereInput = {
    completionStatus: "COMPLETED",
    deletedAt: null,
    appointment: deliveredBy(expertProfileId),
  };
  const lifetime = await prisma.appointmentOccurrence.count({ where });
  const thisMonth = await prisma.appointmentOccurrence.count({
    where: { ...where, startsAt: { gte: startOfMonth } },
  });
  return { thisMonth, lifetime };
}
