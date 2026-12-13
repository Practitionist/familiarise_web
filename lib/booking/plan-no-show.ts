/**
 * An expert's confirmed no-show on a plan session, applied once in the
 * transaction of the door that confirmed it: the void keeps the session on the
 * plan, a live plan reopens until 7 days after the later of its end and the
 * confirmation (`plan-no-show-rules.ts`), a strike is recorded and both sides
 * are told. A live plan moves no money: a session never retaken is refunded at
 * plan end. A plan that closed counting the session as held refunds it now.
 */
import type { Prisma } from "@prisma/client";

import type { Tx } from "@/lib/prisma";
import {
  driveRefundOwed,
  type RefundOwedMarker,
} from "@/lib/payments/operations/refund-owed";
import type { RunFailureReporter } from "@/lib/observability/run-failures";
import { recordExpertStrike } from "./expert-reliability";
import { readOverlappingOutages } from "./outage-windows";
import {
  oweLateNoShowRefundTx,
  type LateNoShowRefund,
} from "./plan-late-no-show-refund";
import { missedNoticeCopy, type MissedPlan } from "./plan-session-notice-copy";
import {
  flushPlanSessionNotices,
  reportPlanSessionFailure,
  stagePlanSessionNotices,
  type StagedPlanSessionNotices,
} from "./plan-session-notices";
import { sessionsTotalOf, subscriptionPlanEnd } from "./entitlement";
import {
  PLAN_MONEY_SELECT,
  planNoShowEffect,
  reopenedPlanEnd,
  type PlanNoShowEffect,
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
          sessionsTotal: true,
          schedulingPeriodStartsAt: true,
          schedulingTimezone: true,
          requestedBy: { select: { userId: true } },
          mentorshipPlan: {
            select: {
              title: true,
              totalSessions: true,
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
 * What a confirmation that did not reopen the plan says about the session's money: refunded now
 * when the plan closed counting it as held (or whatever is left of it, when nothing is), else
 * refunded by the cancel or plan end that closed it, or at plan end less what already went back.
 */
function closedPlanState(
  status: string,
  effect: PlanNoShowEffect,
  late: LateNoShowRefund | null,
): Exclude<MissedPlan, { state: "reopened" }> {
  if (late) return { state: late.owedPaise > 0 ? "late-refund" : "returned" };
  if (effect === "returned") return { state: "returned" };
  return {
    state: "refunded",
    at: status === "COMPLETED" ? "ended" : "cancelled",
  };
}

/** What one confirmation committed: the notices to attempt and the refunds to drive after it. */
export interface PlanNoShowApplied {
  notices: StagedPlanSessionNotices;
  refunds: RefundOwedMarker[];
}

/**
 * Applies the no-show's effects once its confirmation has been written in this
 * transaction. Null, and nothing written, for any session that is not a plan's
 * confirmed expert-absent void, or whose no-show an earlier confirmation applied.
 */
export async function applyPlanNoShowTx(
  tx: Tx,
  args: {
    occurrenceId: string;
    /** The confirmation's time, from the confirming door. */
    now: Date;
    /** This door voided a session its closed plan had counted as held, so the session is refunded now. */
    heldAtClose?: boolean;
  },
): Promise<PlanNoShowApplied | null> {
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
  const late =
    effect === "ended" && args.heldAtClose
      ? await oweLateNoShowRefundTx(tx, {
          appointmentId: occ.appointmentId,
          occurrenceId: occ.id,
          sessionsTotal: sessionsTotalOf(sub),
        })
      : null;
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
  const closed = closedPlanState(sub.status, effect, late);
  const learnerUserId = sub.requestedBy?.userId;
  const expertUserId = plan.expertProfile?.userId;
  const required = "NO_SHOW_CONFIRMED" as const;
  const notices = await stagePlanSessionNotices(tx, {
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
        plan: newEnd ? { state: "reopened", newEndWhen: when(newEnd) } : closed,
      }),
  });
  return { notices, refunds: late?.markers ?? [] };
}

/**
 * After the confirming commit: drives the late refund it owed (a failure stays
 * on its marker for the retry sweep), then attempts the notices.
 */
export async function finishPlanNoShow(
  applied: PlanNoShowApplied | null,
  op: string,
  failures?: RunFailureReporter,
): Promise<void> {
  if (!applied) return;
  for (const marker of applied.refunds) {
    const outcome = await driveRefundOwed(marker);
    if (outcome.kind === "failed") {
      reportPlanSessionFailure(failures, `${op}.late-refund`, outcome.error, {
        paymentId: marker.paymentId,
        key: marker.key,
      });
    }
  }
  await flushPlanSessionNotices(applied.notices, op, failures);
}
