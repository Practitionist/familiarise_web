/**
 * A paid mentorship as the expert's appointments list reads it: two sessions a
 * week for four plan weeks from Monday 5 October 2026 (Asia/Kolkata), sold as
 * eight sessions.
 */

/** Monday 5 October 2026, 10:00 in the plan's zone: plan week 1 runs to Sunday 11 October. */
export const PLAN_START = new Date("2026-10-05T04:30:00Z");
/** The zone midnight that closes plan week 4. */
export const PLAN_END = new Date("2026-11-01T18:30:00Z");
const HOUR = 3_600_000;

/** A session an hour long; SCHEDULED and confirmed unless said otherwise. */
export type PlanSession = {
  at: string;
  status?: string;
  tentative?: boolean;
};

export const THIS_WEEK_1: PlanSession = { at: "2026-10-08T05:30:00Z" };
export const THIS_WEEK_2: PlanSession = { at: "2026-10-09T05:30:00Z" };
export const NEXT_WEEK_1: PlanSession = { at: "2026-10-13T05:30:00Z" };
export const NEXT_WEEK_2: PlanSession = { at: "2026-10-14T05:30:00Z" };

export function mentorshipRow(
  sessions: PlanSession[],
  over: {
    sessionsTotal?: number;
    planEndsAt?: Date;
    status?: string;
    payments?: unknown[];
    rescheduleRequests?: unknown[];
  } = {},
) {
  return {
    id: "appt-1",
    appointmentType: "MENTORSHIP",
    mentorshipId: "sub-1",
    organizationId: null,
    payments: over.payments ?? [],
    participants: [],
    rescheduleRequests: over.rescheduleRequests ?? [],
    statusHistory: [],
    occurrences: sessions.map((s, i) => ({
      id: `occ-${i}`,
      appointmentId: "appt-1",
      startsAt: new Date(s.at),
      endsAt: new Date(new Date(s.at).getTime() + HOUR),
      isTentative: s.tentative ?? false,
      completionStatus: s.status ?? "SCHEDULED",
      deletedAt: null,
      meeting: null,
    })),
    mentorship: {
      id: "sub-1",
      status: over.status ?? "APPROVED",
      bookingSource: "DIRECT_CHECKOUT",
      schedulingPeriodStartsAt: PLAN_START,
      schedulingTimezone: "Asia/Kolkata",
      planEndsAt: over.planEndsAt ?? PLAN_END,
      sessionsTotal: over.sessionsTotal ?? 8,
      sessionsPerWeek: 2,
      sessionsRefunded: 0,
      mentorshipPlan: {
        id: "plan-1",
        title: "Mentorship",
        sessionsPerWeek: 2,
        durationInMonths: 1,
        totalSessions: 8,
        expertProfile: {
          id: "cp-1",
          userId: "u-expert",
          user: { id: "u-expert", name: "Ethan", image: null },
        },
      },
      requestedBy: {
        id: "ce-1",
        userId: "u-learner",
        user: { id: "u-learner", name: "Rachel", image: null },
      },
    },
  };
}
