/**
 * A plan's tranche dates and cycle notice, written in the transaction of the door that changed its sessions: the
 * outcome sweep's verdict and the plan completion settle the cycle; a ruling, a void and a cancel date or re-date the tranches.
 */
import type { StagedTrigger } from "@/lib/novu";
import { stageBell, type StageBellTx } from "@/lib/novu/stage-bell";
import { NOVU_WORKFLOWS } from "@/lib/novu/workflows";
import { notificationHref } from "@/lib/novu/resolve-href";
import { stageSubscriptionLifecycleEmailOrAbort } from "@/lib/email/senders/booking";
import type { StagingTx } from "@/lib/email/senders/shared";
import type { StagedRecipientEmail } from "@/lib/email/send-to-recipients";
import {
  computeHoldUntil,
  holdHoursFor,
  stampConsultantHolds,
} from "@/lib/payments/payouts/earnings-hold";
import type { Prisma } from "@prisma/client";
import type { Tx } from "@/lib/prisma";

import {
  isCompletedOccurrence,
  isVerifiedDelivery,
  planWeekNumber,
  maturedTrancheOrdinal,
  soldTermsOf,
  subscriptionEntitlement,
  subscriptionTranches,
  type EntitlementOccurrence,
  type SoldTermsShape,
} from "./entitlement";

/** The claim that makes a plan week's renewal notice once-only, kept until no verdict of the plan can repeat it. */
const CYCLE_NOTICE_SCOPE = "subscription-cycle-notice";
const CYCLE_NOTICE_KEPT_AFTER_PLAN_END_MS = 14 * 24 * 3_600_000;

type SettleTx = Pick<
  Tx,
  "appointment" | "expertEarnings" | "idempotencyRecord"
> &
  StageBellTx &
  StagingTx;

/**
 * One transaction-scoped advisory lock per plan: every transaction that dates a plan's tranches takes it
 * once, before any row lock or write, so those writers run one at a time and each reads what the previous
 * one committed. `$executeRaw` because the lock function returns void, which the driver adapter cannot read.
 */
export async function lockPlanTranches(
  tx: Pick<Tx, "$executeRaw">,
  appointmentId: string,
): Promise<void> {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`plan-tranches:${appointmentId}`}, 42))`;
}

/** Tranches the accrual parked and nothing has stamped yet. */
const UNSTAMPED_STATUSES = ["PENDING", "PENDING_TRUST"] as const;
/** A held tranche is stamped too: its hold keeps it HELD, and its release then finds a date to wait for. */
const UNSTAMPED = {
  OR: [
    { status: { in: [...UNSTAMPED_STATUSES] } },
    { status: "HELD" as const, preHoldStatus: { in: [...UNSTAMPED_STATUSES] } },
  ],
};

type DeliverySub = SoldTermsShape & {
  schedulingPeriodStartsAt: Date;
  schedulingTimezone: string;
  planEndsAt: Date | null;
};

/**
 * The plan's tranches as sold and the highest one its verified sessions have
 * matured (-1 for none). Once every session the buyer kept is delivered, every
 * tranche has matured, including one a session-count refund cut short.
 */
function deliveredTranches(
  sub: DeliverySub,
  occurrences: EntitlementOccurrence[],
  now: Date,
) {
  const terms = soldTermsOf(sub);
  const entitlement = subscriptionEntitlement({
    ...terms,
    occurrences,
    schedulingPeriodStartsAt: sub.schedulingPeriodStartsAt,
    schedulingTimezone: sub.schedulingTimezone,
    planEndsAt: sub.planEndsAt,
    now,
  });
  const tranches = subscriptionTranches(terms, terms.sessionsTotal);
  const verified = occurrences.filter(isVerifiedDelivery).length;
  const matured =
    entitlement.total > 0 && verified >= entitlement.total
      ? tranches.count - 1
      : maturedTrancheOrdinal(tranches, verified);
  return { terms, entitlement, tranches, matured };
}

/** The sessions and terms a plan's tranche dates are decided from. */
const PLAN_DELIVERY_SELECT = {
  payments: {
    where: { paymentStatus: "SUCCEEDED", deletedAt: null },
    select: { id: true },
  },
  mentorship: {
    select: {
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
    select: {
      startsAt: true,
      endsAt: true,
      completionStatus: true,
      isTentative: true,
      deletedAt: true,
    },
  },
} satisfies Prisma.AppointmentSelect;

/**
 * Every tranche up to the highest matured one that is still unstamped is
 * dated a full hold from the plan's last verified session end, however late
 * that session was verified; the organisation rows once the last tranche has
 * matured.
 */
async function stampMaturedTranches(
  tx: Pick<Tx, "expertEarnings"> & {
    organizationEarnings?: Pick<Tx["organizationEarnings"], "updateMany">;
  },
  plan: {
    sub: DeliverySub;
    occurrences: (EntitlementOccurrence & { endsAt: Date })[];
    paymentIds: string[];
  },
  now: Date,
) {
  const { tranches, matured } = deliveredTranches(
    plan.sub,
    plan.occurrences,
    now,
  );
  if (matured < 0 || plan.paymentIds.length === 0) return;
  const lastVerifiedEnd = plan.occurrences
    .filter(isVerifiedDelivery)
    .reduce<Date | null>(
      (max, o) => (!max || o.endsAt > max ? o.endsAt : max),
      null,
    );
  const holdUntilAt = computeHoldUntil({
    capturedAt: lastVerifiedEnd ?? now,
    lastOccurrenceEndsAt: lastVerifiedEnd,
    holdHours: holdHoursFor("MENTORSHIP"),
  });
  await stampConsultantHolds(
    tx,
    {
      paymentId: { in: plan.paymentIds },
      cycleOrdinal: { lte: matured },
      holdUntilAt: null,
      ...UNSTAMPED,
    },
    holdUntilAt,
  );
  if (matured >= tranches.count - 1) {
    await tx.organizationEarnings?.updateMany?.({
      where: {
        paymentId: { in: plan.paymentIds },
        holdUntilAt: null,
        ...UNSTAMPED,
      },
      data: { holdUntilAt },
    });
  }
}

/**
 * A plan session a person just ruled delivered dates the tranches it matures
 * in the ruling's transaction, as a verified completion would have. The caller holds {@link lockPlanTranches}.
 */
export async function stampRuledTranches(
  tx: Pick<Tx, "appointment" | "expertEarnings" | "organizationEarnings">,
  args: { appointmentId: string; now: Date },
): Promise<void> {
  const wrapper = await tx.appointment.findUnique({
    where: { id: args.appointmentId },
    select: PLAN_DELIVERY_SELECT,
  });
  if (wrapper?.mentorship?.status !== "APPROVED") return;
  await stampMaturedTranches(
    tx,
    {
      sub: wrapper.mentorship,
      occurrences: wrapper.occurrences,
      paymentIds: wrapper.payments.map((p) => p.id),
    },
    args.now,
  );
}

/**
 * The plan's tranches and, for each matured one, the end of the verified
 * session that matured it, in order of end: keyed by that end, with the
 * ordinals it dates.
 */
function standingTrancheDates(
  sub: DeliverySub,
  occurrences: (EntitlementOccurrence & { endsAt: Date })[],
  now: Date,
) {
  const { entitlement, tranches, matured } = deliveredTranches(
    sub,
    occurrences,
    now,
  );
  const ends = occurrences
    .filter(isVerifiedDelivery)
    .map((o) => o.endsAt.getTime())
    .sort((a, b) => a - b);
  const dates = new Map<number, number[]>();
  let ordinal = 0;
  for (const [index, end] of ends.entries()) {
    const verified = index + 1;
    const reached =
      entitlement.total > 0 && verified >= entitlement.total
        ? tranches.count - 1
        : maturedTrancheOrdinal(tranches, verified);
    for (; ordinal <= Math.min(reached, matured); ordinal++) {
      dates.set(end, [...(dates.get(end) ?? []), ordinal]);
    }
  }
  return { tranches, matured, dates };
}

/**
 * A live plan's tranche is dated only by sessions that still stand. Called in
 * the transaction that voided or un-verified a delivered session: every
 * unreleased tranche above the highest cycle still delivered in full returns
 * to unstamped for the next completion to stamp, and every unreleased one at
 * or below it is dated again from the verified session that matures it. The
 * organisation rows follow the last tranche. A READY, BATCHED or PAID row is
 * left alone. The caller holds {@link lockPlanTranches}.
 */
export async function redateTranchesAfterVoid(
  tx: Pick<Tx, "appointment" | "expertEarnings" | "organizationEarnings">,
  args: { appointmentId: string; now: Date },
): Promise<void> {
  const wrapper = await tx.appointment.findUnique({
    where: { id: args.appointmentId },
    select: PLAN_DELIVERY_SELECT,
  });
  if (
    wrapper?.mentorship?.status !== "APPROVED" ||
    wrapper.payments.length === 0
  ) {
    return;
  }
  const { tranches, matured, dates } = standingTrancheDates(
    wrapper.mentorship,
    wrapper.occurrences,
    args.now,
  );
  const stamped = {
    paymentId: { in: wrapper.payments.map((p) => p.id) },
    holdUntilAt: { not: null },
    ...UNSTAMPED,
  };
  await tx.expertEarnings.updateMany({
    where: { ...stamped, cycleOrdinal: { gt: matured } },
    data: { holdUntilAt: null },
  });
  const holdFrom = (end: number) =>
    computeHoldUntil({
      capturedAt: new Date(end),
      lastOccurrenceEndsAt: new Date(end),
      holdHours: holdHoursFor("MENTORSHIP"),
    });
  for (const [end, ordinals] of dates) {
    await stampConsultantHolds(
      tx,
      { ...stamped, cycleOrdinal: { in: ordinals } },
      holdFrom(end),
    );
  }
  // The mirror of the settle stamp, which dates these rows only once the last tranche has matured.
  const lastEnd = [...dates].find(([, ordinals]) =>
    ordinals.includes(tranches.count - 1),
  )?.[0];
  await tx.organizationEarnings.updateMany({
    where: stamped,
    data: { holdUntilAt: lastEnd === undefined ? null : holdFrom(lastEnd) },
  });
}

/**
 * Terminal stamp on cancellation: whatever tranche value the refund leaves
 * behind (a half-delivered cycle, the kept share of a late cancel) must still
 * reach the consultant, and no further completion will ever stamp it. The
 * refund cascade that follows caps each row at share − refunded, so stamping
 * first changes nothing about what it claws back.
 */
export async function stampTranchesOnCancel(
  tx: {
    expertEarnings?: Pick<
      Tx["expertEarnings"],
      "findMany" | "findFirst" | "aggregate" | "updateMany"
    >;
    organizationEarnings?: Pick<Tx["organizationEarnings"], "updateMany">;
  },
  args: { paymentId: string; now: Date },
): Promise<number> {
  const holdUntilAt = computeHoldUntil({
    capturedAt: args.now,
    lastOccurrenceEndsAt: null,
    holdHours: holdHoursFor("MENTORSHIP"),
  });
  const stamped = tx.expertEarnings
    ? await stampConsultantHolds(
        { expertEarnings: tx.expertEarnings },
        {
          paymentId: args.paymentId,
          cycleOrdinal: { not: null },
          holdUntilAt: null,
          ...UNSTAMPED,
        },
        holdUntilAt,
      )
    : 0;
  await tx.organizationEarnings?.updateMany?.({
    where: {
      paymentId: args.paymentId,
      holdUntilAt: null,
      ...UNSTAMPED,
    },
    data: { holdUntilAt },
  });
  return stamped;
}

/**
 * Dates the tranches the plan's verified sessions have matured and, when nothing is left scheduled while a next
 * batch can still be booked, stages the subscriber's bell and required email, all on `tx`; a failed render throws
 * and rolls `tx` back. The caller holds {@link lockPlanTranches}.
 */
export async function settleSubscriptionCycle(
  tx: SettleTx & {
    organizationEarnings?: Pick<Tx["organizationEarnings"], "updateMany">;
  },
  args: { appointmentId: string; now: Date },
): Promise<{ bells: StagedTrigger[]; emails: StagedRecipientEmail[] }> {
  const none = { bells: [], emails: [] };
  const wrapper = await tx.appointment.findUnique({
    where: { id: args.appointmentId },
    relationLoadStrategy: "join",
    select: {
      organizationId: true,
      payments: {
        where: { paymentStatus: "SUCCEEDED", deletedAt: null },
        select: { id: true },
      },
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
          requestedBy: { select: { userId: true } },
          mentorshipPlan: {
            select: {
              title: true,
              totalSessions: true,
              sessionsPerWeek: true,
              durationInMonths: true,
              expertProfile: {
                select: { user: { select: { name: true } } },
              },
            },
          },
        },
      },
      occurrences: {
        select: {
          startsAt: true,
          endsAt: true,
          completionStatus: true,
          isTentative: true,
          deletedAt: true,
        },
      },
    },
  });
  if (wrapper?.mentorship?.status !== "APPROVED") return none;
  const sub = wrapper.mentorship;

  // The money half; tranches follow the sessions sold, as they were minted at capture.
  await stampMaturedTranches(
    tx,
    {
      sub,
      occurrences: wrapper.occurrences,
      paymentIds: wrapper.payments.map((p) => p.id),
    },
    args.now,
  );
  const { terms, entitlement } = deliveredTranches(
    sub,
    wrapper.occurrences,
    args.now,
  );

  // Nothing live and a next batch the consultant can still place: the cycle just closed.
  if (entitlement.scheduled !== 0 || entitlement.cycle.nextBatch === 0) {
    return none;
  }

  const consulteeUserId = sub.requestedBy?.userId;
  if (!consulteeUserId) return none;
  // The 1-based plan week the last delivered session sits in: one cycle, and one renewal notice, per plan week.
  const lastDelivered = wrapper.occurrences
    .filter((o) => !o.deletedAt && isCompletedOccurrence(o))
    .reduce<Date | null>((latest, o) => {
      const at = new Date(o.startsAt);
      return !latest || at > latest ? at : latest;
    }, null);
  const cycleOrdinal = lastDelivered
    ? planWeekNumber(
        {
          sessionsPerWeek: terms.sessionsPerWeek,
          durationInMonths: terms.durationInMonths,
          schedulingPeriodStartsAt: sub.schedulingPeriodStartsAt,
          schedulingTimezone: sub.schedulingTimezone,
        },
        lastDelivered,
      )
    : 1;
  const cycleKey = `sub:${sub.id}:cycle:${cycleOrdinal}`;
  // The week's bell and email are claimed together; a lost claim means that week's notice already went.
  const claim = await tx.idempotencyRecord.createMany({
    data: {
      scope: CYCLE_NOTICE_SCOPE,
      key: cycleKey,
      userId: consulteeUserId,
      requestHash: cycleKey,
      completedAt: args.now,
      expiresAt: new Date(
        Math.max(entitlement.planEndsAt.getTime(), args.now.getTime()) +
          CYCLE_NOTICE_KEPT_AFTER_PLAN_END_MS,
      ),
    },
    skipDuplicates: true,
  });
  if (claim.count === 0) return none;
  const dashboardUrl = notificationHref(wrapper.organizationId, "appointments");
  const consultantName =
    sub.mentorshipPlan.expertProfile?.user?.name ?? "Your consultant";
  // Staged on `tx` only, so an unconfigured Novu raises nothing here; the caller attempts it after commit.
  const bell = await stageBell(tx, {
    workflowId: NOVU_WORKFLOWS.SUBSCRIPTION_RENEWED,
    recipients: [consulteeUserId],
    payload: {
      subscriptionId: sub.id,
      planTitle: sub.mentorshipPlan.title,
      consultantName,
      remainingSessions: entitlement.remaining,
      nextBatch: entitlement.cycle.nextBatch,
      dashboardUrl,
    },
    dedupeKey: cycleKey,
  });
  const emails = await stageSubscriptionLifecycleEmailOrAbort(tx, {
    subscriptionId: sub.id,
    userIds: [consulteeUserId],
    kind: "SUBSCRIPTION_RENEWED",
    planTitle: sub.mentorshipPlan.title,
    consultantName,
    nextBatch: entitlement.cycle.nextBatch,
    remainingSessions: entitlement.remaining,
    dashboardUrl,
  });
  return { bells: bell ? [bell] : [], emails };
}
