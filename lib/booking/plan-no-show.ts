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
import {
  CANCELLED_PLAN_VOID_REASON,
  EXPERT_ABSENT_REFUND_REASON,
} from "./expert-absent-refund";
import { readPlanClose } from "./plan-cancel-quote";
import { isSettleableVoidVerdict } from "./misses";
import { readOverlappingOutages } from "./outage-windows";
import {
  oweLateNoShowRefundTx,
  type LateNoShowRefund,
} from "./plan-late-no-show-refund";
import {
  missedNoticeCopy,
  renewalLine,
  type MissedPlan,
} from "./plan-session-notice-copy";
import {
  flushPlanSessionNotices,
  reportPlanSessionFailure,
  stagePlanSessionNotices,
  type StagedPlanSessionNotices,
} from "./plan-session-notices";
import { sessionsTotalOf, mentorshipPlanEnd } from "./entitlement";
import {
  PLAN_MONEY_SELECT,
  planNoShowEffect,
  reopenedPlanEnd,
  type PlanNoShowEffect,
} from "./plan-no-show-rules";
import { followPlanEnd, type RenewalShift } from "./renewal-window";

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

/**
 * What the session counted as before this door's verdict: `held` by a plan that closed on it, `open` while it was
 * not judged or its verdict had no confirmation, or `final` once a void had been settled with its plan's close.
 */
export type PriorVerdict = "held" | "open" | "final";

/** Whether the plan's close kept the session's money, so a verdict that it was not held owes its share now. */
const closeKeptItsMoney = (status: string, prior: PriorVerdict): boolean =>
  prior === "held" || (prior === "open" && status === "CANCELLED");

/** The reason on that refund: an operator overruled a held session, or the verdict a cancel had waited for. */
const refundReason = (prior: PriorVerdict): string =>
  prior === "held" ? EXPERT_ABSENT_REFUND_REASON : CANCELLED_PLAN_VOID_REASON;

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
  if (late?.owes) {
    return { state: late.reviewed ? "late-review" : "late-refund" };
  }
  if (late) return { state: "returned" };
  if (effect === "returned") return { state: "returned" };
  return {
    state: "refunded",
    at: status === "COMPLETED" ? "ended" : "cancelled",
  };
}

/** What one confirmation committed: the notices to attempt and the refunds to drive after it. */
export interface PlanNoShowApplied {
  notices: StagedPlanSessionNotices | null;
  refunds: RefundOwedMarker[];
}

type PlanNoShowRow = NonNullable<
  Prisma.AppointmentOccurrenceGetPayload<{ select: typeof PLAN_NO_SHOW_SELECT }>
>;
type PlanNoShowPlan = NonNullable<PlanNoShowRow["appointment"]["mentorship"]>;

/** Owes the session's share on a plan that has closed; the close says which of its sessions it kept. */
async function oweSessionShareTx(
  tx: Tx,
  occ: PlanNoShowRow,
  sub: PlanNoShowPlan,
  reason: string,
): Promise<LateNoShowRefund> {
  const { appointmentId, id: occurrenceId } = occ;
  const close = await readPlanClose(
    tx,
    { mentorshipId: sub.id, status: sub.status },
    appointmentId,
  );
  return oweLateNoShowRefundTx(tx, {
    appointmentId,
    occurrenceId,
    sessionsTotal: sessionsTotalOf(sub),
    closedAt: close?.at ?? null,
    reason,
  });
}

/**
 * A later ruling on a session whose no-show was already applied, after its plan closed counting it
 * as held: no second strike or extension, only the session's refund if it is still owed, and one
 * notice telling the learner it is refunded.
 */
async function owedAgainTx(
  tx: Tx,
  occ: PlanNoShowRow,
  sub: PlanNoShowPlan,
  prior: PriorVerdict,
): Promise<PlanNoShowApplied | null> {
  const late = await oweSessionShareTx(tx, occ, sub, refundReason(prior));
  const learnerUserId = sub.requestedBy?.userId;
  if (!late.owes || !learnerUserId) {
    return late.markers.length > 0
      ? { notices: null, refunds: late.markers }
      : null;
  }
  const notices = await stagePlanSessionNotices(tx, {
    appointmentId: occ.appointmentId,
    organizationId: occ.appointment.organizationId,
    key: `${PLAN_NO_SHOW_MARKER_PREFIX}${occ.id}:refund`,
    emailType: "PLAN_SESSION_MISSED",
    parties: [
      { userId: learnerUserId, side: "learner", required: "NO_SHOW_CONFIRMED" },
    ],
    copyFor: (side, when) =>
      missedNoticeCopy({
        side,
        planTitle: sub.mentorshipPlan.title,
        sessionWhen: when(occ.startsAt),
        plan: { state: late.reviewed ? "late-review" : "late-refund" },
      }),
  });
  return { notices, refunds: late.markers };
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
    prior: PriorVerdict;
    /** The cancel had refunded part of this session, and the door has just owed the rest. */
    restOwed?: boolean;
  },
): Promise<PlanNoShowApplied | null> {
  const occ = await tx.appointmentOccurrence.findUnique({
    relationLoadStrategy: "join",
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
  // The strike, the extension and the notices commit with the marker, so a marker means they were
  // applied. The money is the refund key's to decide: a later ruling that voids a session a closed
  // plan counted as held still owes it.
  const marker = `${PLAN_NO_SHOW_MARKER_PREFIX}${occ.id}`;
  if (
    await tx.systemEvent.findFirst({
      where: { correlationId: marker },
      select: { id: true },
    })
  ) {
    return closeKeptItsMoney(sub.status, args.prior)
      ? owedAgainTx(tx, occ, sub, args.prior)
      : null;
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
      ? reopenedPlanEnd(mentorshipPlanEnd(sub), args.now)
      : null;
  let renewal: RenewalShift | null = null;
  if (newEnd) {
    const { count } = await tx.mentorship.updateMany({
      where: { id: sub.id, status: "APPROVED", planEndsAt: sub.planEndsAt },
      data: { planEndsAt: newEnd },
    });
    if (count === 0) throw new PlanNoShowMovedError(sub.id);
    renewal = await followPlanEnd(tx, {
      mentorshipId: sub.id,
      from: mentorshipPlanEnd(sub),
      to: newEnd,
    });
  }
  const late =
    effect === "ended" && closeKeptItsMoney(sub.status, args.prior)
      ? await oweSessionShareTx(tx, occ, sub, refundReason(args.prior))
      : null;
  await recordExpertStrike(tx, {
    expertProfileId: plan.expertProfileId,
    cause: "EXPERT_NO_SHOW",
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
  const closed: Exclude<MissedPlan, { state: "reopened" }> = args.restOwed
    ? { state: "rest-refund" }
    : closedPlanState(sub.status, effect, late);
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
        plan: newEnd
          ? {
              state: "reopened",
              newEndWhen: when(newEnd),
              renewalLine: renewalLine(side, renewal, when),
            }
          : closed,
      }),
  });
  return { notices, refunds: late?.markers ?? [] };
}

/**
 * A session a cancelled plan had left for its verdict, just found not held for any cause but the expert's confirmed
 * absence (`applyPlanNoShowTx`), in this transaction: its share is owed at once. Null for a plan not cancelled, and
 * for a void that still waits for its confirmation. The caller holds the plan's payments (`lockBookingPayments`).
 */
export async function oweCancelledPlanVoidTx(
  tx: Tx,
  occurrenceId: string,
): Promise<PlanNoShowApplied | null> {
  const occ = await tx.appointmentOccurrence.findUnique({
    relationLoadStrategy: "join",
    where: { id: occurrenceId },
    select: PLAN_NO_SHOW_SELECT,
  });
  const sub = occ?.appointment.mentorship;
  if (
    !occ ||
    sub?.status !== "CANCELLED" ||
    occ.completionStatus !== "VOIDED" ||
    !isSettleableVoidVerdict(occ)
  ) {
    return null;
  }
  const { markers } = await oweSessionShareTx(
    tx,
    occ,
    sub,
    CANCELLED_PLAN_VOID_REASON,
  );
  return markers.length > 0 ? { notices: null, refunds: markers } : null;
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
