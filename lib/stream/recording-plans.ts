/** The plan behind a room, whichever kind of booking it is, with what decides who may record it. */
import type { Prisma } from "@prisma/client";

const planSelect = {
  expertProfileId: true,
  organizationId: true,
  recordingEnabled: true,
} as const;

const groupPlanSelect = {
  ...planSelect,
  // An accepted co-presenter may record and stop too.
  collaborators: {
    where: {
      status: "ACCEPTED" as const,
      expertProfile: { deletedAt: null },
    },
    select: { expertProfileId: true, role: true },
  },
} as const;

const SOLD_PLANS = {
  class: { include: { classPlan: { select: groupPlanSelect } } },
  mentorship: {
    include: {
      mentorshipPlan: { select: planSelect },
      requestedBy: { select: { userId: true } },
    },
  },
} satisfies Prisma.AppointmentInclude;

/** Read an extra session through `withParentPlan`: its plan is its class's or mentorship's. */
export const RECORDING_PLANS_INCLUDE = {
  ...SOLD_PLANS,
  webinar: { include: { webinarPlan: { select: groupPlanSelect } } },
  consultation: { include: { consultationPlan: { select: planSelect } } },
  trial: { include: { mentorshipPlan: { select: planSelect } } },
  extraOf: { include: SOLD_PLANS },
} satisfies Prisma.AppointmentInclude;

export const SYNC_SOLD_PLANS = {
  mentorship: { include: { mentorshipPlan: true } },
  class: { include: { classPlan: true } },
} as const;

/** What `syncSessionRecordings` needs to title a recording and tell its audience; the orphan reconciler reads the same. */
export const SYNC_MEETING_INCLUDE = {
  occurrence: {
    include: {
      appointment: {
        include: {
          ...SYNC_SOLD_PLANS,
          consultation: { include: { consultationPlan: true } },
          trial: { include: { mentorshipPlan: true } },
          webinar: { include: { webinarPlan: true } },
          extraOf: { include: SYNC_SOLD_PLANS },
        },
      },
    },
  },
} as const;
