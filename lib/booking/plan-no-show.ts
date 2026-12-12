/**
 * An expert's confirmed no-show on a plan session, applied once in the
 * transaction of the door that confirmed it: the void keeps the session on the
 * plan, `planEndsAt` moves 7 days, a strike is recorded and both sides are
 * told. No money moves: a session never retaken is refunded at plan end.
 */
import type { Prisma } from "@prisma/client";

import type { Tx } from "@/lib/prisma";
import {
  recordExpertStrike,
  sessionHasNoShowStrike,
} from "./expert-reliability";
import { readOverlappingOutages } from "./outage-windows";
import { missedNoticeCopy } from "./plan-session-notice-copy";
import {
  stagePlanSessionNotices,
  type StagedPlanSessionNotices,
} from "./plan-session-notices";
import { extendedPlanEnd } from "./session-return";

/** A declared incident or maintenance window overlaps the session: the miss is not the expert's. */
export class PlanNoShowDuringOutageError extends Error {
  constructor(readonly occurrenceId: string) {
    super(`An outage overlaps plan session ${occurrenceId}'s no-show`);
    this.name = "PlanNoShowDuringOutageError";
  }
}

/** The plan's end changed since it was read; the confirmation rolls back and is tried again. */
export class PlanNoShowMovedError extends Error {
  constructor(readonly mentorshipId: string) {
    super(`Plan ${mentorshipId} changed while its no-show was confirmed`);
    this.name = "PlanNoShowMovedError";
  }
}

const PLAN_NO_SHOW_SELECT = {
  id: true,
  appointmentId: true,
  startsAt: true,
  endsAt: true,
  completionStatus: true,
  outcome: true,
  outcomeConfirmedAt: true,
  appointment: {
    select: {
      organizationId: true,
      mentorship: {
        select: {
          id: true,
          status: true,
          planEndsAt: true,
          schedulingPeriodStartsAt: true,
          schedulingTimezone: true,
          requestedBy: { select: { userId: true } },
          mentorshipPlan: {
            select: {
              title: true,
              durationInMonths: true,
              expertProfileId: true,
              expertProfile: { select: { userId: true } },
            },
          },
        },
      },
    },
  },
} satisfies Prisma.AppointmentOccurrenceSelect;

/**
 * Applies the no-show's effects once its confirmation has been written in this
 * transaction. Null, and nothing written, for any session that is not a plan's
 * confirmed expert-absent void, or whose strike an earlier confirmation wrote.
 */
export async function applyPlanNoShowTx(
  tx: Tx,
  args: { occurrenceId: string },
): Promise<StagedPlanSessionNotices | null> {
  const occ = await tx.appointmentOccurrence.findUnique({
    where: { id: args.occurrenceId },
    select: PLAN_NO_SHOW_SELECT,
  });
  const sub = occ?.appointment.mentorship;
  if (
    !occ ||
    !sub ||
    occ.completionStatus !== "VOIDED" ||
    occ.outcome !== "HOST_ABSENT" ||
    !occ.outcomeConfirmedAt
  ) {
    return null;
  }
  const plan = sub.mentorshipPlan;
  // Every effect commits with the strike, so a strike on this session means all of them were applied.
  if (
    await sessionHasNoShowStrike(tx, {
      expertProfileId: plan.expertProfileId,
      occurrenceId: occ.id,
    })
  ) {
    return null;
  }
  if ((await readOverlappingOutages(tx, [occ])).length > 0) {
    throw new PlanNoShowDuringOutageError(occ.id);
  }
  // A plan that has ended or been cancelled has no end left to move.
  const extended = sub.status === "APPROVED";
  if (extended) {
    const { count } = await tx.mentorship.updateMany({
      where: { id: sub.id, status: "APPROVED", planEndsAt: sub.planEndsAt },
      data: { planEndsAt: extendedPlanEnd(sub) },
    });
    if (count === 0) throw new PlanNoShowMovedError(sub.id);
  }
  await recordExpertStrike(tx, {
    expertProfileId: plan.expertProfileId,
    cause: "CONSULTANT_NO_SHOW",
    appointmentId: occ.appointmentId,
    occurrenceIds: [occ.id],
    organizationId: occ.appointment.organizationId,
  });
  const learnerUserId = sub.requestedBy?.userId;
  const expertUserId = plan.expertProfile?.userId;
  return stagePlanSessionNotices(tx, {
    appointmentId: occ.appointmentId,
    key: `plan-no-show:${occ.id}`,
    emailType: "PLAN_SESSION_MISSED",
    startsAt: occ.startsAt,
    parties: [
      ...(learnerUserId
        ? [{ userId: learnerUserId, side: "learner" as const }]
        : []),
      ...(expertUserId
        ? [{ userId: expertUserId, side: "host" as const }]
        : []),
    ],
    copyFor: (side, sessionWhen) =>
      missedNoticeCopy({ side, planTitle: plan.title, sessionWhen, extended }),
  });
}
