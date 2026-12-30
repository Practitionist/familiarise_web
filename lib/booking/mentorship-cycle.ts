/**
 * A plan's tranche dates and cycle notice, written in the transaction of the door that changed its sessions: the outcome
 * sweep's verdict, an ops ruling and the plan completion settle the cycle; a void and a cancel re-date or stamp the tranches.
 */
import type { StagedTrigger } from "@/lib/novu";
import { stageBell, type StageBellTx } from "@/lib/novu/stage-bell";
import { NOVU_WORKFLOWS, notificationScope } from "@/lib/novu/workflows";
import { notificationHref } from "@/lib/novu/resolve-href";
import { stageMentorshipLifecycleEmailOrAbort } from "@/lib/email/senders/booking";
import type { StagingTx } from "@/lib/email/senders/shared";
import type { StagedRecipientEmail } from "@/lib/email/send-to-recipients";
import {
  computeHoldUntil,
  holdHoursFor,
  stampExpertHolds,
} from "@/lib/payments/payouts/earnings-hold";
import {
  lockShares,
  placeShares,
  takeBackExpertShares,
  takeBackOrgShares,
} from "@/lib/payments/payouts/take-back-released";
import type { Prisma } from "@prisma/client";
import type { Tx } from "@/lib/prisma";

import {
  isCompletedOccurrence,
  isVerifiedDelivery,
  placeableNow,
  planWeekNumber,
  maturedTrancheOrdinal,
  soldTermsOf,
  mentorshipEntitlement,
  mentorshipTranches,
  type EntitlementOccurrence,
  type SoldTermsShape,
} from "./entitlement";

/** The claim that makes a plan week's renewal notice once-only, kept until no verdict of the plan can repeat it. */
const CYCLE_NOTICE_SCOPE = "mentorship-cycle-notice";
const CYCLE_NOTICE_KEPT_AFTER_PLAN_END_MS = 14 * 24 * 3_600_000;

type SettleTx = Pick<
  Tx,
  | "appointment"
  | "expertEarnings"
  | "idempotencyRecord"
  | "ledgerTransaction"
  | "refund"
  | "systemEvent"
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
  const entitlement = mentorshipEntitlement({
    ...terms,
    occurrences,
    schedulingPeriodStartsAt: sub.schedulingPeriodStartsAt,
    schedulingTimezone: sub.schedulingTimezone,
    planEndsAt: sub.planEndsAt,
    now,
  });
  const tranches = mentorshipTranches(terms, terms.sessionsTotal);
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

/** Rows a session's verdict may date: unstamped ones, and sent ones, whose date says whether they still stand. */
const DATABLE = {
  OR: [
    ...UNSTAMPED.OR,
    { status: { in: ["BATCHED" as const, "PAID" as const] } },
  ],
};

/**
 * Every tranche up to the highest matured one that is still unstamped is
 * dated a full hold from the plan's last verified session end, however late
 * that session was verified; the organisation rows once the last tranche has
 * matured.
 */
async function stampMaturedTranches(
  tx: Parameters<typeof placeShares>[0] & {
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
  // A share the bank already has takes one of the matured places, so none is dated twice over.
  const due = (await placeShares(tx, plan.paymentIds)).filter(
    (s) => s.place !== null && s.place <= matured && s.holdUntilAt === null,
  );
  if (due.length > 0) {
    await stampExpertHolds(
      tx,
      { id: { in: due.map((s) => s.id) }, holdUntilAt: null, ...DATABLE },
      holdUntilAt,
    );
  }
  if (matured >= tranches.count - 1) {
    await tx.organizationEarnings?.updateMany?.({
      where: {
        paymentId: { in: plan.paymentIds },
        holdUntilAt: null,
        ...DATABLE,
      },
      data: { holdUntilAt },
    });
  }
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
 * the transaction that voided or un-verified a delivered session: a released
 * tranche whose date goes, or moves ahead, is taken back unless the bank has
 * it; then every unreleased tranche above the highest cycle still delivered in
 * full returns to unstamped for the next completion to stamp, and every one at
 * or below it is dated again from the verified session that matures it. The
 * organisation rows follow the last tranche. An ended plan's tranche keeps its
 * date, since no completion would stamp it again; the release gates hold it.
 * The caller holds {@link lockPlanTranches}.
 */
export async function redateTranchesAfterVoid(
  tx: Tx,
  args: { appointmentId: string; now: Date },
): Promise<void> {
  const wrapper = await tx.appointment.findUnique({
    where: { id: args.appointmentId },
    select: PLAN_DELIVERY_SELECT,
  });
  if (!wrapper?.mentorship || wrapper.payments.length === 0) return;
  const { tranches, matured, dates } = standingTrancheDates(
    wrapper.mentorship,
    wrapper.occurrences,
    args.now,
  );
  const paymentId = { in: wrapper.payments.map((p) => p.id) };
  await lockShares(tx, paymentId.in);
  const placed = await placeShares(tx, paymentId.in);
  /** The shares placed on these weeks, or on none that still stands. */
  const onWeeks = (weeks: readonly number[] | "none") => ({
    id: {
      in: placed.flatMap((s) =>
        s.place !== null &&
        (weeks === "none" ? s.place > matured : weeks.includes(s.place))
          ? [s.id]
          : [],
      ),
    },
  });
  await takeBackExpertShares(tx, onWeeks("none"), null, args.now);
  // The mirror of the settle stamp, which dates these rows only once the last tranche has matured.
  const lastEnd = [...dates].find(([, ordinals]) =>
    ordinals.includes(tranches.count - 1),
  )?.[0];
  const holdFrom = (end: number) =>
    computeHoldUntil({
      capturedAt: new Date(end),
      lastOccurrenceEndsAt: new Date(end),
      holdHours: holdHoursFor("MENTORSHIP"),
    });
  const orgHoldUntilAt = lastEnd === undefined ? null : holdFrom(lastEnd);
  await takeBackOrgShares(tx, { paymentId }, orgHoldUntilAt, args.now);
  if (wrapper.mentorship.status !== "APPROVED") return;
  const stamped = {
    paymentId,
    holdUntilAt: { not: null },
    ...UNSTAMPED,
  };
  await tx.expertEarnings.updateMany({
    where: {
      ...onWeeks("none"),
      holdUntilAt: { not: null },
      ...DATABLE,
    },
    data: { holdUntilAt: null },
  });
  for (const [end, ordinals] of dates) {
    await takeBackExpertShares(tx, onWeeks(ordinals), holdFrom(end), args.now);
    await stampExpertHolds(
      tx,
      { ...stamped, ...onWeeks(ordinals) },
      holdFrom(end),
    );
  }
  await tx.organizationEarnings.updateMany({
    where: { ...stamped, ...(orgHoldUntilAt ? {} : DATABLE) },
    data: { holdUntilAt: orgHoldUntilAt },
  });
}

/**
 * Terminal stamp on cancellation: whatever tranche value the refund leaves
 * behind (a half-delivered cycle, the kept share of a late cancel) must still
 * reach the expert, and no further completion will ever stamp it. The pay of a
 * session that still waits for its verdict is dated too, and the release gate
 * holds the plan's pay until that verdict (`CANCELLED_PLAN_AWAITS_VERDICT`). The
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
    ? await stampExpertHolds(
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
export async function settleMentorshipCycle(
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
      organization: { select: { name: true } },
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

  // Nothing live and a batch the allocate page would place now (none while a released session awaits its time): the cycle closed.
  if (entitlement.scheduled !== 0 || placeableNow(entitlement) === 0) {
    return none;
  }

  const learnerUserId = sub.requestedBy?.userId;
  if (!learnerUserId) return none;
  // The 1-based plan week of the last decided session: one cycle, and one renewal notice, per plan week. A voided
  // session counts, so its void and the void's undoing claim the same week.
  const lastDecided = wrapper.occurrences
    .filter(
      (o) =>
        !o.deletedAt &&
        (isCompletedOccurrence(o) || o.completionStatus === "VOIDED"),
    )
    .reduce<Date | null>((latest, o) => {
      const at = new Date(o.startsAt);
      return !latest || at > latest ? at : latest;
    }, null);
  const cycleOrdinal = lastDecided
    ? planWeekNumber(
        {
          sessionsPerWeek: terms.sessionsPerWeek,
          durationInMonths: terms.durationInMonths,
          schedulingPeriodStartsAt: sub.schedulingPeriodStartsAt,
          schedulingTimezone: sub.schedulingTimezone,
        },
        lastDecided,
      )
    : 1;
  const cycleKey = `sub:${sub.id}:cycle:${cycleOrdinal}`;
  // The week's bell and email are claimed together; a lost claim means that week's notice already went.
  const claim = await tx.idempotencyRecord.createMany({
    data: {
      scope: CYCLE_NOTICE_SCOPE,
      key: cycleKey,
      userId: learnerUserId,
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
  const expertName =
    sub.mentorshipPlan.expertProfile?.user?.name ?? "Your expert";
  // Staged on `tx` only, so an unconfigured Novu raises nothing here; the caller attempts it after commit.
  const bell = await stageBell(tx, {
    workflowId: NOVU_WORKFLOWS.MENTORSHIP_RENEWED,
    recipients: [learnerUserId],
    payload: {
      ...notificationScope(wrapper.organizationId, wrapper.organization?.name),
      mentorshipId: sub.id,
      planTitle: sub.mentorshipPlan.title,
      expertName,
      remainingSessions: entitlement.remaining,
      nextBatch: entitlement.cycle.nextBatch,
      dashboardUrl,
    },
    dedupeKey: cycleKey,
  });
  const emails = await stageMentorshipLifecycleEmailOrAbort(tx, {
    mentorshipId: sub.id,
    userIds: [learnerUserId],
    kind: "MENTORSHIP_RENEWED",
    planTitle: sub.mentorshipPlan.title,
    expertName,
    nextBatch: entitlement.cycle.nextBatch,
    remainingSessions: entitlement.remaining,
    dashboardUrl,
  });
  return { bells: bell ? [bell] : [], emails };
}
