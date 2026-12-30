/**
 * Refunds of single sessions of a 1:1 plan: k sessions come off the plan along
 * with their share of the price, so the expert never delivers a session whose
 * earnings were already reversed. `Mentorship.sessionsRefunded` records them.
 */
import type { Prisma } from "@prisma/client";
import type { Tx } from "@/lib/prisma";
import {
  soldTermsOf,
  mentorshipEntitlement,
  mentorshipIsOver,
  sessionShareOf,
} from "@/lib/booking/entitlement";
import { planPricing } from "@/lib/payments/billing/plan-payers-read";
import { LIVE_MENTORSHIP_STATUSES } from "@/lib/booking/transitions";

export interface PlanRefundBasis {
  mentorshipId: string;
  /** Sessions sold at purchase (T in the refund formula). */
  sessionsTotal: number;
  sessionsRefunded: number;
  /**
   * Live, before its end and with no owed refund marker: only then can a
   * session-count remedy take sessions off it. A cancelled, ended or settling
   * plan is paid by its own settlement.
   */
  open: boolean;
  /** Not yet completed or cancelled: a void can still give sessions back. */
  live: boolean;
  /** Sessions neither delivered, booked nor already removed; 0 unless open. */
  removable: number;
  /** Sessions of the plan that were voided, earliest first: the ones a refund by session count may name. */
  voided: { id: string; startsAt: Date }[];
}

/** The plan a payment bought, as a partial refund sees it; null for any other payment. */
export async function planRefundBasis(
  tx: Pick<Tx, "payment">,
  paymentId: string,
  now = new Date(),
): Promise<PlanRefundBasis | null> {
  const payment = await tx.payment.findUnique({
    relationLoadStrategy: "join",
    where: { id: paymentId },
    select: {
      refundOwedKey: true,
      appointment: {
        select: {
          mentorship: {
            select: {
              id: true,
              status: true,
              sessionsTotal: true,
              sessionsPerWeek: true,
              sessionsRefunded: true,
              schedulingPeriodStartsAt: true,
              schedulingTimezone: true,
              planEndsAt: true,
              mentorshipPlan: {
                select: {
                  totalSessions: true,
                  sessionsPerWeek: true,
                  durationInMonths: true,
                },
              },
            },
          },
          occurrences: {
            orderBy: { startsAt: "asc" },
            select: {
              id: true,
              startsAt: true,
              endsAt: true,
              completionStatus: true,
              isTentative: true,
              deletedAt: true,
            },
          },
        },
      },
    },
  });
  const sub = payment?.appointment?.mentorship;
  if (!sub || !payment?.appointment) return null;
  const terms = soldTermsOf(sub);
  const live = LIVE_MENTORSHIP_STATUSES.includes(sub.status);
  const open =
    live && !mentorshipIsOver(sub, now) && payment.refundOwedKey === null;
  const entitlement = mentorshipEntitlement({
    ...terms,
    occurrences: payment.appointment.occurrences,
    schedulingPeriodStartsAt: sub.schedulingPeriodStartsAt,
    schedulingTimezone: sub.schedulingTimezone,
    planEndsAt: sub.planEndsAt,
    now,
  });
  return {
    mentorshipId: sub.id,
    sessionsTotal: terms.sessionsTotal,
    sessionsRefunded: sub.sessionsRefunded,
    open,
    live,
    removable: open ? entitlement.remaining : 0,
    voided: payment.appointment.occurrences
      .filter((o) => o.completionStatus === "VOIDED" && !o.deletedAt)
      .map((o) => ({ id: o.id, startsAt: o.startsAt })),
  };
}

/** What refunding one session of the plan comes to, then two, up to all that can come off it: to its payment, and to a member who paid for an extra one. */
export async function sessionCountShares(
  tx: Tx,
  payment: { id: string; amountPaise: number; organizationId: string | null },
  { sessionsTotal, removable }: PlanRefundBasis,
): Promise<{ paise: number; memberPaise: number }[]> {
  const pricing = await planPricing(tx, payment);
  return Array.from({ length: removable }, (_, i) => {
    const beside = pricing.takingOff(i + 1);
    return {
      paise:
        sessionShareOf(pricing.salePaise, i + 1, sessionsTotal) +
        beside.adjustPaise,
      memberPaise: beside.memberParts.reduce((sum, part) => sum + part, 0),
    };
  });
}

/** Of `occurrenceIds`, the sessions an approved support refund took off the plan: the ones it names, else the one its case is about. */
export async function takenOffByName(
  tx: Pick<Tx, "supportFinancialRecommendation">,
  payment: string | Prisma.PaymentWhereInput,
  occurrenceIds: readonly string[],
): Promise<Set<string>> {
  if (occurrenceIds.length === 0) return new Set();
  const removals = await tx.supportFinancialRecommendation.findMany({
    where: {
      payment: typeof payment === "string" ? { id: payment } : payment,
      isApproved: true,
      voidedAt: null,
      sessionsRemoved: { gt: 0 },
    },
    select: {
      coveredOccurrenceIds: true,
      case: { select: { appointmentOccurrenceId: true } },
    },
  });
  const named = new Set(
    removals.flatMap((r) =>
      r.coveredOccurrenceIds.length > 0
        ? r.coveredOccurrenceIds
        : (r.case.appointmentOccurrenceId ?? []),
    ),
  );
  return new Set(occurrenceIds.filter((id) => named.has(id)));
}

/** Of a plan's outage voids, those a refund paid by name while the session came off the plan: support's, or an incident's cash. */
export async function outagesRefundedByName(
  tx: Pick<Tx, "supportFinancialRecommendation" | "incidentRemedy">,
  paymentId: string,
  occurrenceIds: readonly string[],
): Promise<Set<string>> {
  if (occurrenceIds.length === 0) return new Set();
  const named = await takenOffByName(tx, paymentId, occurrenceIds);
  const incidents = await tx.incidentRemedy.findMany({
    where: {
      paymentId,
      occurrenceId: { in: [...occurrenceIds] },
      kind: "REFUND_NOW",
    },
    select: { occurrenceId: true },
  });
  return new Set([...named, ...incidents.map((r) => r.occurrenceId)]);
}

/**
 * Takes one session an incident refunds in cash off a plan still live past its
 * end, in the transaction that stamps the refund, so a later reopening never
 * offers it again. A plan that has closed offers nothing and is left as it is.
 */
export async function takeRefundedSessionOff(
  tx: Pick<Tx, "mentorship">,
  plan: { mentorshipId: string; sessionsTotal: number },
): Promise<void> {
  await tx.mentorship.updateMany({
    where: {
      id: plan.mentorshipId,
      status: { in: LIVE_MENTORSHIP_STATUSES },
    },
    data: {
      sessionsRefunded: { increment: 1 },
      sessionsTotal: plan.sessionsTotal,
    },
  });
}

export type PlanSessionsChange =
  | { ok: true; sessionsRefunded: number }
  | {
      ok: false;
      reason:
        | "NOT_A_PLAN"
        | "PLAN_CLOSED"
        | "EXCEEDS_REMOVABLE"
        | "NOT_REMOVED"
        | "PLAN_SETTLED"
        | "RACED";
      removable: number;
    };

/**
 * Removes `sessions` from the open plan behind `paymentId` inside the caller's
 * tx, by CAS on the count it read. A legacy row's entitlement is stamped with it.
 */
export async function removePlanSessions(
  tx: Pick<Tx, "payment" | "mentorship">,
  paymentId: string,
  sessions: number,
): Promise<PlanSessionsChange> {
  const basis = await planRefundBasis(tx, paymentId);
  if (!basis) return { ok: false, reason: "NOT_A_PLAN", removable: 0 };
  if (!basis.open) return { ok: false, reason: "PLAN_CLOSED", removable: 0 };
  if (sessions > basis.removable)
    return {
      ok: false,
      reason: "EXCEEDS_REMOVABLE",
      removable: basis.removable,
    };
  const next = basis.sessionsRefunded + sessions;
  const moved = await tx.mentorship.updateMany({
    where: {
      id: basis.mentorshipId,
      sessionsRefunded: basis.sessionsRefunded,
    },
    data: { sessionsRefunded: next, sessionsTotal: basis.sessionsTotal },
  });
  if (moved.count !== 1)
    return { ok: false, reason: "RACED", removable: basis.removable };
  return { ok: true, sessionsRefunded: next };
}

/**
 * Puts back sessions a withdrawn remedy removed, by CAS on the count it read.
 * A plan that completed or was cancelled settled without those sessions, so
 * their refund is still owed: the void is refused. Fewer removed than asked too.
 */
export async function restorePlanSessions(
  tx: Pick<Tx, "payment" | "mentorship">,
  paymentId: string,
  sessions: number,
): Promise<PlanSessionsChange> {
  const basis = await planRefundBasis(tx, paymentId);
  if (!basis) return { ok: false, reason: "NOT_A_PLAN", removable: 0 };
  if (!basis.live) return { ok: false, reason: "PLAN_SETTLED", removable: 0 };
  if (basis.sessionsRefunded < sessions)
    return { ok: false, reason: "NOT_REMOVED", removable: basis.removable };
  const next = basis.sessionsRefunded - sessions;
  const moved = await tx.mentorship.updateMany({
    where: {
      id: basis.mentorshipId,
      sessionsRefunded: basis.sessionsRefunded,
    },
    data: { sessionsRefunded: next },
  });
  if (moved.count !== 1)
    return { ok: false, reason: "RACED", removable: basis.removable };
  return { ok: true, sessionsRefunded: next };
}
