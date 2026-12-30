import type { AppointmentStatus, Prisma, TrialStatus } from "@prisma/client";
import {
  managedByExpertUserWhere,
  notSuspendedByPlanOrgWhere,
} from "@/lib/enterprise/membership-guards";

/**
 * Who may open a plan material: the plan's owner, its accepted co-hosts, org
 * operators who manage the plan's materials, and learners on a paid booking.
 * A file scoped to one batch opens only for a live seat on that batch.
 * Every material list and the open routes use these arms, so a listed file can
 * always be opened and an unpaid booking never reaches one.
 */

/** Paid, accepted request states; anything else (requested, awaiting payment, closed) is not a buyer. */
export const PAID_REQUEST_STATUSES: AppointmentStatus[] = [
  "APPROVED",
  "COMPLETED",
];

const LIVE_SEAT_STATUSES = ["CONFIRMED", "ATTENDED"] as const;

/** Trial states that follow a confirmed booking; PENDING and AWAITING_PAYMENT are not buyers yet. */
const TRIAL_ACCESS_STATUSES: TrialStatus[] = [
  "SCHEDULED",
  "COMPLETED",
  "CONVERTED",
];

/** A paid, accepted request, by `userId` when given, else by any learner. */
function paidRequestWhere(userId?: string) {
  return {
    ...(userId ? { requestedBy: { userId } } : {}),
    status: { in: PAID_REQUEST_STATUSES },
    appointment: { is: { deletedAt: null } },
  };
}

/**
 * A paid learner seat on a run or batch, held by `userId` when given, else by
 * anyone; a host's or collaborator's participant row is never one.
 */
function paidSeatWhere(userId?: string) {
  return {
    status: { not: "CANCELLED" as const },
    appointment: {
      is: {
        deletedAt: null,
        participants: {
          some: {
            ...(userId ? { userId } : {}),
            role: "LEARNER" as const,
            status: { in: [...LIVE_SEAT_STATUSES] },
          },
        },
      },
    },
  };
}

/** A trial is the plan's front door: once its call is confirmed or held, the learner reads what a subscriber does. */
function heldTrialWhere(userId?: string) {
  return {
    ...(userId ? { learnerProfile: { userId } } : {}),
    status: { in: TRIAL_ACCESS_STATUSES },
    appointment: { is: { deletedAt: null } },
  };
}

/** Materials a learner reaches through their own paid bookings. */
export function learnerMaterialWhere(
  userId: string,
): Prisma.PlanMaterialWhereInput {
  const paidRequest = paidRequestWhere(userId);
  const paidSeat = paidSeatWhere(userId);
  return {
    OR: [
      { consultationPlan: { consultations: { some: paidRequest } } },
      { mentorshipPlan: { mentorships: { some: paidRequest } } },
      { mentorshipPlan: { trials: { some: heldTrialWhere(userId) } } },
      // Whole offering or one session of every run: a live seat on any run.
      { webinarId: null, webinarPlan: { webinars: { some: paidSeat } } },
      { webinar: { is: paidSeat } },
      // Whole offering or one session of every batch: a live seat on any batch.
      { classId: null, classPlan: { classes: { some: paidSeat } } },
      { class: { is: paidSeat } },
    ],
  };
}

/**
 * Plans on which no booking admits any learner to a material, by the arms
 * `learnerMaterialWhere` reads; one filter per plan type.
 */
export const NO_LEARNER_ENTITLED = {
  consultation: {
    consultations: { none: paidRequestWhere() },
  } satisfies Prisma.ConsultationPlanWhereInput,
  mentorship: {
    mentorships: { none: paidRequestWhere() },
    trials: { none: heldTrialWhere() },
  } satisfies Prisma.MentorshipPlanWhereInput,
  webinar: {
    webinars: { none: paidSeatWhere() },
  } satisfies Prisma.WebinarPlanWhereInput,
  class: {
    classes: { none: paidSeatWhere() },
  } satisfies Prisma.ClassPlanWhereInput,
};

/**
 * Materials a host reaches as the plan's owner or an accepted co-host; on an
 * organisation's plan the owner only while its active expert, and a co-host
 * unless it has suspended them.
 */
export function hostMaterialWhere(
  userId: string,
): Prisma.PlanMaterialWhereInput {
  const owns = managedByExpertUserWhere(userId);
  const cohost = {
    ...notSuspendedByPlanOrgWhere(userId),
    collaborators: {
      some: { status: "ACCEPTED" as const, expertProfile: { userId } },
    },
  };
  return {
    OR: [
      { consultationPlan: owns },
      { mentorshipPlan: owns },
      { webinarPlan: { OR: [owns, cohost] } },
      { classPlan: { OR: [owns, cohost] } },
    ],
  };
}

/** Learner or host access in one filter. */
export function materialReaderWhere(
  userId: string,
): Prisma.PlanMaterialWhereInput {
  return { OR: [hostMaterialWhere(userId), learnerMaterialWhere(userId)] };
}
