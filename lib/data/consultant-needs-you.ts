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
  UNSETTLED_MISS,
  makeUpWindowStart,
} from "@/lib/booking/misses";
import { answerableBy, countRequestsToAnswer } from "@/lib/data/needs-you";
import { countReviewsNeedingReply } from "@/lib/reviews-needs-reply";

/**
 * #1527 §7.2 — the consultant Home's "Needs you" strip: only what is blocked
 * on this consultant, each with one next click. Attestation is gone (#1569
 * decides outcomes); owed make-ups and reschedule replies took its place.
 * Reads run in sequence under PG_POOL_MAX=1.
 */

export interface ConsultantNeedsYou {
  /** The Requests badge's own number: rows waiting on this consultant's answer. */
  requestsToAnswer: number;
  /** A learner proposed new times and waits on this consultant (#1163). */
  rescheduleReplies: { appointmentId: string; counterpartName: string }[];
  /** #1569 — a host-cancelled or voided class session with no make-up yet. */
  owedMakeUps: {
    appointmentId: string;
    occurrenceId: string;
    title: string;
    /** Made up and HELD by this instant, or every seat is refunded one unit. */
    deadline: string;
  }[];
  /** Learner uploads waiting on this consultant's review. */
  documentsAwaitingReview: number;
  /** Collaboration invitations this consultant has not answered. */
  collabInvites: number;
  /** Live reviews with no reply from this consultant. */
  reviewsToReply: number;
}

const DAY_MS = 86_400_000;
const LIST_TAKE = 5;

/** 1:1 and subscription bookings on this consultant's plans no org hosts (sponsor-tagged included). */
const personalOneToOne = (
  consultantProfileId: string,
): Prisma.AppointmentWhereInput => ({
  OR: [
    {
      consultation: {
        consultationPlan: {
          expertProfileId: consultantProfileId,
          ...PERSONAL_PLAN_HOST,
        },
      },
    },
    {
      mentorship: {
        mentorshipPlan: {
          expertProfileId: consultantProfileId,
          ...PERSONAL_PLAN_HOST,
        },
      },
    },
  ],
});

async function readRescheduleReplies(consultantProfileId: string, now: Date) {
  const rows = await prisma.rescheduleRequest.findMany({
    where: {
      // Propose → accept or decline is the whole flow; the only open status.
      status: "PENDING_REVIEW",
      ...answerableBy(now),
      initiatorRole: "LEARNER",
      appointment: personalOneToOne(consultantProfileId),
    },
    orderBy: { createdAt: "asc" },
    take: LIST_TAKE,
    select: { appointmentId: true, initiatedBy: { select: { name: true } } },
    relationLoadStrategy: "join",
  });
  return rows.map((r) => ({
    appointmentId: r.appointmentId,
    counterpartName: r.initiatedBy?.name ?? "A learner",
  }));
}

/**
 * The same pairing the class detail uses (ClassSessionControls): a miss is
 * owed until a live occurrence with its ordinal exists or the sweep settles
 * its seats; the window runs 14 days from the miss, or from the confirmation
 * of a void whose verdict waited for one (not owed until then).
 */
async function readOwedMakeUps(consultantProfileId: string, now: Date) {
  const misses = await prisma.appointmentOccurrence.findMany({
    where: {
      ...UNSETTLED_MISS,
      appointment: {
        class: {
          classPlan: {
            expertProfileId: consultantProfileId,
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

export async function readConsultantNeedsYou(
  consultantProfileId: string,
  now: Date = new Date(),
): Promise<ConsultantNeedsYou> {
  const requestsToAnswer = await countRequestsToAnswer({
    expertProfileId: consultantProfileId,
  });
  const rescheduleReplies = await readRescheduleReplies(
    consultantProfileId,
    now,
  );
  const owedMakeUps = await readOwedMakeUps(consultantProfileId, now);
  const documentsAwaitingReview = await prisma.appointmentDocument.count({
    where: {
      deletedAt: null,
      uploadedByRole: "LEARNER",
      reviewStatus: "PENDING",
      appointment: personalOneToOne(consultantProfileId),
    },
  });
  // Same live-plan predicate as the Collaborations page, so the count matches what Respond opens.
  const collabInvites = await prisma.collaborator.count({
    where: {
      expertProfileId: consultantProfileId,
      status: "PENDING",
      OR: [LIVE_WEBINAR_COLLABORATOR, LIVE_CLASS_COLLABORATOR],
    },
  });
  const reviewsToReply = await countReviewsNeedingReply(consultantProfileId);
  return {
    requestsToAnswer,
    rescheduleReplies,
    owedMakeUps,
    documentsAwaitingReview,
    collabInvites,
    reviewsToReply,
  };
}

/** Every booking arm this consultant delivers, personal or org-funded. */
const deliveredBy = (
  consultantProfileId: string,
): Prisma.AppointmentWhereInput => ({
  OR: [
    {
      consultation: {
        consultationPlan: { expertProfileId: consultantProfileId },
      },
    },
    {
      mentorship: { mentorshipPlan: { expertProfileId: consultantProfileId } },
    },
    { webinar: { webinarPlan: { expertProfileId: consultantProfileId } } },
    { class: { classPlan: { expertProfileId: consultantProfileId } } },
  ],
});

/** #1527 — Home's "This month" card and its one milestone line; no engine. */
export async function readSessionsDelivered(
  consultantProfileId: string,
  startOfMonth: Date,
): Promise<{ thisMonth: number; lifetime: number }> {
  const where: Prisma.AppointmentOccurrenceWhereInput = {
    completionStatus: "COMPLETED",
    deletedAt: null,
    appointment: deliveredBy(consultantProfileId),
  };
  const lifetime = await prisma.appointmentOccurrence.count({ where });
  const thisMonth = await prisma.appointmentOccurrence.count({
    where: { ...where, startsAt: { gte: startOfMonth } },
  });
  return { thisMonth, lifetime };
}
