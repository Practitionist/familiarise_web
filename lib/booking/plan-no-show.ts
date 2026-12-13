/**
 * An expert's confirmed no-show on a plan session, applied once in the
 * transaction of the door that confirmed it: the void keeps the session on the
 * plan, a live plan reopens until 7 days after the later of its end and the
 * confirmation (`plan-no-show-rules.ts`), a strike is recorded and both sides
 * are told. No money moves: a session never retaken is refunded at plan end.
 */
import type { Prisma } from "@prisma/client";

import type { Tx } from "@/lib/prisma";
import { recordExpertStrike } from "./expert-reliability";
import { readOverlappingOutages } from "./outage-windows";
import { missedNoticeCopy } from "./plan-session-notice-copy";
import {
  stagePlanSessionNotices,
  type StagedPlanSessionNotices,
} from "./plan-session-notices";
import { subscriptionPlanEnd } from "./entitlement";
import {
  PLAN_MONEY_SELECT,
  planNoShowEffect,
  reopenedPlanEnd,
} from "./plan-no-show-rules";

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

/** The once-only marker of one session's applied no-show; retention keeps it forever (`STATE_BEARING_EVENT_PREFIXES`). */
export const PLAN_NO_SHOW_MARKER_PREFIX = "plan-no-show:";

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
      payments: PLAN_MONEY_SELECT,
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
 * confirmed expert-absent void, or whose no-show an earlier confirmation applied.
 */
export async function applyPlanNoShowTx(
  tx: Tx,
  /** `now` is the confirmation's time, from the confirming door. */
  args: { occurrenceId: string; now: Date },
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
  // Every effect commits with the marker, so a marker on this session means all of them were applied.
  const marker = `${PLAN_NO_SHOW_MARKER_PREFIX}${occ.id}`;
  if (
    await tx.systemEvent.findFirst({
      where: { correlationId: marker },
      select: { id: true },
    })
  ) {
    return null;
  }
  if ((await readOverlappingOutages(tx, [occ])).length > 0) {
    throw new PlanNoShowDuringOutageError(occ.id);
  }
  // A live plan reopens so the session can be retaken; one settled, cancelled or already refunded does not.
  const effect = planNoShowEffect(
    { status: sub.status, payments: occ.appointment.payments },
    occ.id,
  );
  const newEnd =
    effect === "reopens"
      ? reopenedPlanEnd(subscriptionPlanEnd(sub), args.now)
      : null;
  if (newEnd) {
    const { count } = await tx.mentorship.updateMany({
      where: { id: sub.id, status: "APPROVED", planEndsAt: sub.planEndsAt },
      data: { planEndsAt: newEnd },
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
  await tx.systemEvent.create({
    data: {
      organizationId: occ.appointment.organizationId,
      category: "BOOKING",
      severity: "INFO",
      message: "Plan no-show applied",
      context: { appointmentId: occ.appointmentId, occurrenceId: occ.id },
      correlationId: marker,
    },
  });
  const learnerUserId = sub.requestedBy?.userId;
  const expertUserId = plan.expertProfile?.userId;
  const required = "NO_SHOW_CONFIRMED" as const;
  return stagePlanSessionNotices(tx, {
    appointmentId: occ.appointmentId,
    organizationId: occ.appointment.organizationId,
    key: marker,
    emailType: "PLAN_SESSION_MISSED",
    // Both notices reach their recipient whatever their switches say: the marker makes a replay a no-op.
    parties: [
      ...(learnerUserId
        ? [{ userId: learnerUserId, side: "learner" as const, required }]
        : []),
      ...(expertUserId
        ? [{ userId: expertUserId, side: "host" as const, required }]
        : []),
    ],
    copyFor: (side, when) =>
      missedNoticeCopy({
        side,
        planTitle: plan.title,
        sessionWhen: when(occ.startsAt),
        plan: newEnd
          ? { reopened: true, newEndWhen: when(newEnd) }
          : {
              reopened: false,
              because: effect === "returned" ? "returned" : "ended",
            },
      }),
  });
}
