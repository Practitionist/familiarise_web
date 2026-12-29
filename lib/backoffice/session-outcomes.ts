/**
 * The ops side of session outcomes: overturn one session's verdict
 * (`session.set-outcome`), confirm a negative one (`session.confirm-outcome`),
 * read Stream's record of a session again
 * (`session.reread-attendance`), and page through the sessions only a human
 * can decide. A void's make-up or refund is money, so an overturn that would
 * un-void a session is refused once either has happened. Expert absent on a
 * consultation cancels and refunds the whole booking where every live session
 * is expert absent, and otherwise voids the one session; either way with a strike.
 */

import { dateClassSeatPay } from "@/lib/payments/payouts/class-seat-pay";
import {
  OccurrenceCompletionStatus,
  type OccurrenceOutcome,
  type Prisma,
} from "@prisma/client";

import prisma, { type Tx } from "@/lib/prisma";
import {
  cancelUnstartedMakeUp,
  occurrenceRefundKey,
  onClassSessionVoided,
  onClassVoidConfirmed,
  withdrawReliabilityFlag,
} from "@/lib/booking/class-sessions";
import { isCompletedOccurrence } from "@/lib/booking/entitlement";
import { flushNotificationsAfter } from "@/lib/novu/stage-then-attempt";
import {
  classifySessionOutcome,
  COMPLETION_FOR_OUTCOME,
  HOST_ATTRIBUTED_OUTCOMES,
} from "@/lib/booking/session-outcome";
import {
  flushClassVoidNotices,
  OUTCOME_REPORT_FIELDS,
  readOutageWindows,
  readRoomEnd,
  REPORT_PARTIES_SELECT,
  reportParties,
} from "@/lib/booking/session-outcome-sweep";
import {
  CLASSIFIED_REPORT_REASONS,
  countedEffect,
  reasonSide,
} from "@/lib/booking/outcome-reports";
import { SupportFlowReasonEnum } from "@/schemas/enums";
import {
  SESSION_HOSTS_SELECT,
  sessionHostUserIds,
} from "@/lib/booking/session-hosts";
import {
  SETTLE_MEETING_SELECT,
  settleOccurrenceAttendance,
  type AttendanceSettlement,
} from "@/lib/meetings/settle-attendance";
import {
  isAgedNeedsHuman,
  isNegativeMoneyOutcome,
  isSettleableVoidVerdict,
  makeUpWindowStart,
  needsHumanWhere,
  PROPOSED_EXPERT_NO_SHOW,
  reportWindowClosesAt,
} from "@/lib/booking/misses";
import { lockBookingPayments } from "@/lib/booking/plan-advances";
import { oweReleasedSeats } from "@/lib/booking/released-seat-outage";
import { followSessionRuling } from "@/lib/booking/corrected-ruling";
import { SessionPayInFlightError } from "@/lib/payments/operations/corrected-fault";
import { takenOffByName } from "@/lib/booking/plan-refund";
import {
  lockPlanTranches,
  redateTranchesAfterVoid,
  settleMentorshipCycle,
} from "@/lib/booking/mentorship-cycle";
import {
  claimNoShowTx,
  NoShowDuringOutageError,
  readNoShowClaim,
  oweSessionNoShowRefundTx,
  readOperatorNoShowClaim,
  readSessionNoShow,
  settleClaimedNoShow,
  settleSessionNoShowRefund,
  type NoShowClaim,
  type NoShowClaimBar,
  type NoShowSibling,
  type SessionNoShowRefund,
} from "@/lib/booking/expert-no-show";
import {
  applyEventHostMissTx,
  finishEventHostMiss,
} from "@/lib/booking/event-host-miss";
import { recordExpertStrike } from "@/lib/booking/expert-reliability";
import { refundPaidForPaise } from "@/lib/booking/class-series";
import {
  isOwedInFull,
  lateOutageShortfall,
  readPlanClose,
} from "@/lib/booking/late-outage";
import { settleCancelledClassMissTx } from "@/lib/booking/cancelled-class-miss";
import { refundNamesSession } from "@/lib/booking/plan-no-show-rules";
import {
  driveRefundOwed,
  heldMarkerRefusal,
  stampRefundOwed,
  type RefundOwedMarker,
} from "@/lib/payments/operations/refund-owed";
import {
  applyPlanNoShowTx,
  finishPlanNoShow,
  oweCancelledPlanVoidTx,
  PlanNoShowDuringOutageError,
  PlanNoShowMovedError,
  type PlanNoShowApplied,
  type PriorVerdict,
} from "@/lib/booking/plan-no-show";
import { readOverlappingOutages } from "@/lib/booking/outage-windows";
import { IllegalTransitionError } from "@/lib/enterprise/transitions";
import { createRunFailureReporter } from "@/lib/observability/run-failures";
import {
  OCCURRENCE_COMPLETION_ALLOWED_FROM,
  transitionOccurrenceCompletion,
} from "@/lib/booking/transitions";
import {
  APPOINTMENT_HEADLINE_SELECT,
  appointmentHeadline,
  headlineUserIds,
  type HeadlineUser,
} from "@/lib/data/appointment-headline";
import { meetingEndReasonSchema } from "@/lib/meetings/end-reasons";
import {
  prepareReviewedOutcomeNotices,
  stageOutcomeNotices,
  type PreparedOutcomeNotices,
  type StagedOutcomeNotices,
} from "@/lib/booking/outcome-notices";
import { reportSentryError } from "@/lib/observability/report";
import { withAppointmentLock } from "@/utils/appointmentlock";
import {
  NEEDS_HUMAN_DEFAULT_SORT,
  NEEDS_HUMAN_PAGE_SIZE,
  type NeedsHumanPage,
  type NeedsHumanReport,
  type NeedsHumanSort,
} from "./needs-human-queue";
import { OpsRefusal } from "./ops-refusal-error";
import { RequiredEmailRenderError } from "@/lib/email/senders/shared";

const DECIDED = new Set<OccurrenceCompletionStatus>([
  "COMPLETED",
  "UNVERIFIED",
  "VOIDED",
]);

const paymentsOfSession = (occurrenceId: string) =>
  ({
    appointment: { occurrences: { some: { id: occurrenceId } } },
  }) satisfies Prisma.PaymentWhereInput;

/**
 * The payments refunded for this session: a refund under a key that names it, or a hand refund recorded as paying one.
 * `paidFor` as `refundSettlesPaise` leaves out a payment a hand refund paid only a part of the session to.
 */
export async function paymentsRefundedForSession(
  tx: Pick<Tx, "refund">,
  occurrenceId: string,
  paidFor: typeof refundPaidForPaise = refundPaidForPaise,
): Promise<ReadonlySet<string>> {
  const refunds = await tx.refund.findMany({
    where: {
      status: { notIn: ["FAILED", "CANCELLED"] },
      payment: paymentsOfSession(occurrenceId),
    },
    select: {
      paymentId: true,
      dedupeKey: true,
      amountPaise: true,
      metadata: true,
    },
  });
  return new Set(
    refunds
      .filter(
        (r) =>
          paidFor(r, r.paymentId, (key) =>
            refundNamesSession(key, occurrenceId),
          ) > 0,
      )
      .map((r) => r.paymentId),
  );
}

/** Whether any payment was refunded for this session, or an approved support refund took it off the plan. */
export async function voidRefundExists(
  tx: Pick<Tx, "refund" | "supportFinancialRecommendation">,
  occurrenceId: string,
): Promise<boolean> {
  return (
    (await paymentsRefundedForSession(tx, occurrenceId)).size > 0 ||
    (await takenOffByName(tx, paymentsOfSession(occurrenceId), [occurrenceId]))
      .size > 0
  );
}

const OVERTURN_SELECT = {
  id: true,
  appointmentId: true,
  ordinal: true,
  startsAt: true,
  endsAt: true,
  completionStatus: true,
  outcome: true,
  outcomeConfirmedAt: true,
  voidedAt: true,
  seatsSettledAt: true,
  deletedAt: true,
  isTentative: true,
  appointment: {
    select: {
      classId: true,
      mentorshipId: true,
      organizationId: true,
      consultation: {
        select: {
          consultationPlan: { select: { expertProfileId: true } },
        },
      },
      mentorship: { select: { status: true } },
    },
  },
} satisfies Prisma.AppointmentOccurrenceSelect;

type OverturnRow = Prisma.AppointmentOccurrenceGetPayload<{
  select: typeof OVERTURN_SELECT;
}>;

type OverturnArgs = {
  occurrenceId: string;
  outcome: OccurrenceOutcome;
  actorUserId: string;
  now?: Date;
  /** The door's read before the lock: the overturn is refused unless the row still shows `from`, the verdict `notices` was rendered for. */
  review?: {
    from: OccurrenceOutcome | null;
    notices: PreparedOutcomeNotices | null;
  };
};

/** Ops changing a negative verdict to anything else: both sides were told of it, so both hear the result. */
const isNegativeOverturn = (
  from: OccurrenceOutcome | null,
  to: OccurrenceOutcome,
) => isNegativeMoneyOutcome(from) && from !== to;

/** Only a live, past session the sweep has decided may be overturned. */
function assertDecided(
  occ: OverturnRow | null,
  now: Date,
): asserts occ is OverturnRow {
  if (
    !occ ||
    occ.deletedAt ||
    occ.isTentative ||
    occ.endsAt > now ||
    !DECIDED.has(occ.completionStatus)
  ) {
    throw new OpsRefusal(
      "SESSION_NOT_DECIDED",
      "Only a past session the outcome sweep has decided can be overturned.",
    );
  }
}

/** Whether a payment of the booking still owes a refund that names this session. */
async function voidRefundOwed(
  tx: Pick<Tx, "payment">,
  occ: { id: string; appointmentId: string },
): Promise<boolean> {
  const owing = await tx.payment.findMany({
    where: { appointmentId: occ.appointmentId, refundOwedKey: { not: null } },
    select: { refundOwedKey: true },
  });
  return owing.some(
    (p) => !!p.refundOwedKey && refundNamesSession(p.refundOwedKey, occ.id),
  );
}

/**
 * An un-void is refused once its make-up or refund was honoured or is owed, or a
 * make-up holds the ordinal the un-voided row would take back.
 */
async function assertUnvoidable(tx: Tx, occ: OverturnRow) {
  const makeUp = await tx.appointmentOccurrence.findFirst({
    where: {
      appointmentId: occ.appointmentId,
      ordinal: occ.ordinal,
      id: { not: occ.id },
      deletedAt: null,
      completionStatus: { in: ["SCHEDULED", "COMPLETED", "UNVERIFIED"] },
    },
    select: { id: true },
  });
  if (
    occ.seatsSettledAt ||
    makeUp ||
    (await voidRefundExists(tx, occ.id)) ||
    (await voidRefundOwed(tx, occ))
  ) {
    throw new OpsRefusal(
      "OUTCOME_SETTLED",
      "This void was already made up or refunded, so it can no longer be overturned.",
    );
  }
}

/** A negative verdict ops write is confirmed as written; any other carries no stamp. */
const confirmedByOps = (outcome: OccurrenceOutcome, now: Date) =>
  isNegativeMoneyOutcome(outcome) ? now : null;

type ClassVoidNotices = Awaited<ReturnType<typeof onClassSessionVoided>>;

/**
 * What a relabel writes besides the outcome. A void keeps the start of its 14-day make-up window:
 * only one whose verdict was still waiting for a confirmation starts it now. The start lives in
 * `outcomeConfirmedAt` for a negative outcome and in `voidedAt` for any other (`makeUpWindowStart`).
 */
function relabelStamps(
  occ: OverturnRow,
  outcome: OccurrenceOutcome,
  now: Date,
): { outcomeConfirmedAt: Date | null; voidedAt?: Date } {
  if (occ.completionStatus !== "VOIDED") {
    return { outcomeConfirmedAt: confirmedByOps(outcome, now) };
  }
  const windowStart = makeUpWindowStart(occ) ?? now;
  return isNegativeMoneyOutcome(outcome)
    ? { outcomeConfirmedAt: windowStart }
    : { outcomeConfirmedAt: null, voidedAt: windowStart };
}

/** A relabel inside one status is not a status write; CAS on the status, the outcome and the stamp read. */
async function relabel(
  tx: Tx,
  occ: OverturnRow,
  args: OverturnArgs,
  now: Date,
): Promise<ClassVoidNotices | null> {
  const { count } = await tx.appointmentOccurrence.updateMany({
    // A confirmation or another relabel since the read moves the session, so the miss is not counted twice.
    where: {
      id: occ.id,
      completionStatus: occ.completionStatus,
      outcome: occ.outcome,
      outcomeConfirmedAt: occ.outcomeConfirmedAt,
    },
    data: {
      outcome: args.outcome,
      outcomeAt: now,
      ...relabelStamps(occ, args.outcome, now),
    },
  });
  if (count === 0) {
    throw new OpsRefusal("SESSION_MOVED", "This session changed; reload.");
  }
  // A void newly counted against the host feeds D6's flag;
  // an unconfirmed host void was not counted yet, so ops writing one counts it as a new miss.
  const wasPending =
    isNegativeMoneyOutcome(occ.outcome) && occ.outcomeConfirmedAt === null;
  const wasCountedHost =
    !!occ.outcome &&
    HOST_ATTRIBUTED_OUTCOMES.includes(occ.outcome) &&
    !wasPending;
  const nowHostAttributed =
    HOST_ATTRIBUTED_OUTCOMES.includes(args.outcome) && !wasCountedHost;
  // An unconfirmed void ops relabel now counts as a series miss even when the outage is not the host's.
  if (
    occ.completionStatus === "VOIDED" &&
    (nowHostAttributed || wasPending) &&
    occ.appointment.classId
  ) {
    return onClassSessionVoided(tx, {
      appointmentId: occ.appointmentId,
      occurrenceId: occ.id,
      startsAt: occ.startsAt,
      voidedAt: now,
      hostAttributed: nowHostAttributed,
      relabelled: !wasPending,
    });
  }
  return null;
}

/** The ruling's cycle settle; a required email that does not render refuses the ruling with nothing written. */
async function settleRuledCycle(tx: Tx, appointmentId: string, now: Date) {
  try {
    return await settleMentorshipCycle(tx, { appointmentId, now });
  } catch (error) {
    if (!(error instanceof RequiredEmailRenderError)) throw error;
    throw new OpsRefusal(
      "NOTICE_UNPREPARED",
      "We couldn't prepare the learner's required email, so the outcome was not changed. Try again.",
      503,
    );
  }
}

/** A status move through the CAS helper, plus the class void side effects; `settled` writes the void already settled. */
async function moveStatus(
  tx: Tx,
  occ: OverturnRow,
  args: OverturnArgs,
  to: OccurrenceCompletionStatus,
  now: Date,
  settled = false,
): Promise<ClassVoidNotices | null> {
  await transitionOccurrenceCompletion(tx, {
    where: {
      id: occ.id,
      deletedAt: null,
      isTentative: false,
      // A settle stamp landing after the read must win over an un-void.
      ...(occ.completionStatus === "VOIDED" && { seatsSettledAt: null }),
    },
    to,
    fromIn: [occ.completionStatus],
    data: {
      outcome: args.outcome,
      outcomeAt: now,
      outcomeConfirmedAt: confirmedByOps(args.outcome, now),
      voidedAt: to === "VOIDED" ? now : null,
      ...(settled && { seatsSettledAt: now }),
    },
    reason: `ops:session.set-outcome:${args.outcome}`,
    actorUserId: args.actorUserId,
  });
  // A plan's delivered session voided or un-verified re-dates its tranches. Before the class branch's return, so no path skips it.
  if (
    to !== "COMPLETED" &&
    occ.appointment.mentorship &&
    isCompletedOccurrence(occ)
  ) {
    await redateTranchesAfterVoid(tx, {
      appointmentId: occ.appointmentId,
      now,
    });
  }
  if (to === "VOIDED" && occ.appointment.classId) {
    return onClassSessionVoided(tx, {
      appointmentId: occ.appointmentId,
      occurrenceId: occ.id,
      startsAt: occ.startsAt,
      voidedAt: now,
      hostAttributed: HOST_ATTRIBUTED_OUTCOMES.includes(args.outcome),
    });
  }
  return null;
}

const words = (value: string) => value.toLowerCase().replaceAll("_", " ");

const describeSibling = (sibling: NoShowSibling) =>
  `the session starting ${sibling.startsAt.toISOString()} is ${
    sibling.outcome
      ? `recorded as ${words(sibling.outcome)}`
      : `${words(sibling.completionStatus)} with no outcome`
  }`;

/** A paid booking whose other sessions stand: a void's day-14 refund is the whole payment, so one session cannot be voided alone. */
const otherSessionsStand = (detail: string, occurrenceId?: string) =>
  new OpsRefusal(
    "NO_SHOW_OTHER_SESSIONS_STAND",
    `This paid booking has other sessions that stand (${detail}). A voided consultation session is refunded as the whole payment after 14 days, so expert absent cannot be applied to one session of it. Refund this session's share through a refund recommendation on the booking's support case instead.`,
    409,
    occurrenceId ? { occurrenceId } : undefined,
  );

/**
 * Where the whole-booking claim does not fit, the one session is voided with a strike instead.
 * Answers the refusal when that does not fit either, or null when the session-level void may run.
 */
function sessionVoidRefusal(bar: NoShowClaimBar, now: Date): OpsRefusal | null {
  switch (bar.reason) {
    case "UNPAID":
      return null;
    case "NOT_APPROVED":
      return bar.paid && bar.otherSessions > 0
        ? otherSessionsStand(
            `${bar.otherSessions} besides this one, on a booking that is ${words(bar.status)}`,
          )
        : null;
    case "SIBLING": {
      // A parked session, or one the outcome sweep has not judged yet, may still turn out expert absent.
      const undecided = (o: NoShowSibling) =>
        o.completionStatus === "UNVERIFIED" ||
        (o.completionStatus === "SCHEDULED" && o.endsAt <= now);
      const decided = bar.siblings.find((o) => !undecided(o));
      if (decided)
        return otherSessionsStand(describeSibling(decided), decided.id);
      const [sibling] = bar.siblings;
      return new OpsRefusal(
        "NO_SHOW_SIBLING_SESSION",
        `Another session of this booking has no decision yet: ${describeSibling(sibling)}. Decide that session first. If the expert was absent there too, set it expert absent and the whole booking is cancelled and refunded in full.`,
        409,
        { occurrenceId: sibling.id },
      );
    }
    default:
      return new OpsRefusal(
        "NO_SHOW_NOT_CLAIMABLE",
        "This session's booking has no expert, learner or live session on record, so neither a refund nor a strike can be attributed. Escalate it to engineering with the session id.",
      );
  }
}

const duringOutage = () =>
  new OpsRefusal(
    "NO_SHOW_DURING_OUTAGE",
    "A declared incident or maintenance window overlaps this session, so the miss is not the expert's. Set its outcome to a platform outage instead.",
  );

const sessionMoved = () =>
  new OpsRefusal("SESSION_MOVED", "This session changed; reload.");

/** No strike inside a declared incident or a maintenance window: that miss is not the expert's. */
async function refuseDuringOutage(tx: Tx, occ: OverturnRow): Promise<void> {
  const outages = await readOverlappingOutages(tx, [
    { startsAt: occ.startsAt, endsAt: occ.endsAt },
  ]);
  if (outages.length > 0) throw duringOutage();
}

/** A plan's confirmed expert absence, applied once in the door's transaction; its misses as refusals. */
async function applyPlanNoShow(
  tx: Tx,
  occurrenceId: string,
  now: Date,
  prior: PriorVerdict,
  restOwed = false,
): Promise<PlanNoShowApplied | null> {
  try {
    return await applyPlanNoShowTx(tx, { occurrenceId, now, prior, restOwed });
  } catch (error) {
    if (error instanceof PlanNoShowDuringOutageError) throw duringOutage();
    if (error instanceof PlanNoShowMovedError) throw sessionMoved();
    throw error;
  }
}

/** The claim on the door's transaction, its misses as refusals; answers the refund drive to run after the commit. */
async function runNoShowClaim(
  tx: Tx,
  claim: NoShowClaim,
  actorUserId: string | null,
  now: Date,
): Promise<() => Promise<void>> {
  let claimed: Awaited<ReturnType<typeof claimNoShowTx>>;
  try {
    claimed = await claimNoShowTx(tx, claim, { now, actorUserId });
  } catch (error) {
    if (error instanceof IllegalTransitionError) {
      throw new OpsRefusal("SESSION_MOVED", "This session changed; reload.");
    }
    if (error instanceof NoShowDuringOutageError) throw duringOutage();
    throw error;
  }
  // The owed marker committed with the claim, so a lost drive is retried by the owed-refund sweep.
  return async () => {
    const failures = createRunFailureReporter("admin");
    try {
      await settleClaimedNoShow(
        claim,
        claimed.held,
        { errors: [], failures },
        claimed.seatRevocation,
      );
    } finally {
      failures.flush();
    }
  };
}

/** Parks the session as the unconfirmed expert-absent proposal the claim's compare-and-set cancels. */
async function parkAsNoShowProposal(
  tx: Tx,
  occ: OverturnRow,
  args: OverturnArgs,
  now: Date,
): Promise<void> {
  const proposal = {
    outcome: "HOST_ABSENT",
    outcomeAt: now,
    outcomeConfirmedAt: null,
  } as const;
  if (occ.completionStatus !== "UNVERIFIED") {
    await transitionOccurrenceCompletion(tx, {
      where: { id: occ.id, deletedAt: null, isTentative: false },
      to: "UNVERIFIED",
      fromIn: [occ.completionStatus],
      data: proposal,
      reason: `ops:session.set-outcome:${args.outcome}`,
      actorUserId: args.actorUserId,
    });
    return;
  }
  // Already the proposal: its verdict time stands.
  if (occ.outcome === "HOST_ABSENT" && occ.outcomeConfirmedAt === null) return;
  const { count } = await tx.appointmentOccurrence.updateMany({
    where: {
      id: occ.id,
      deletedAt: null,
      completionStatus: "UNVERIFIED",
      outcome: occ.outcome,
      outcomeConfirmedAt: occ.outcomeConfirmedAt,
    },
    data: proposal,
  });
  if (count === 0) {
    throw new OpsRefusal("SESSION_MOVED", "This session changed; reload.");
  }
}

type SessionStrike = Parameters<typeof recordExpertStrike>[1];

/**
 * Who is refunded in full now for this one session, or null. A paid consultation whose only session
 * this is, completed or still approved, has no make-up to wait for. A cancelled booking keeps what
 * its cancel paid, and a void whose refund already moved owes nothing more.
 */
async function sessionRefundNow(
  tx: Tx,
  occ: OverturnRow,
): Promise<SessionNoShowRefund | null> {
  if (occ.seatsSettledAt) return null;
  const session = await readSessionNoShow(tx, occ.id);
  return session &&
    session.otherSessions === 0 &&
    (session.status === "COMPLETED" || session.status === "APPROVED")
    ? session.refund
    : null;
}

/**
 * Expert absent on a consultation, decided by an operator. Where every live session is expert
 * absent the no-show claim cancels the booking, owes the full refund and writes the strike in this
 * transaction (`claimed`). Otherwise this one session is voided by the door's own void path with a
 * strike (`session`): unpaid, a booking no longer approved, or a session already voided; `refund`
 * names who is then refunded in full at once. The strike is null for a session already confirmed
 * expert absent, whose strike that write recorded.
 */
async function decideConsultationNoShow(
  tx: Tx,
  occ: OverturnRow,
  args: OverturnArgs,
  now: Date,
): Promise<
  | {
      kind: "claimed";
      result: {
        before: { completionStatus: string; outcome: OccurrenceOutcome | null };
        after: {
          completionStatus: OccurrenceCompletionStatus;
          outcome: OccurrenceOutcome;
        };
        afterCommit: () => Promise<void>;
      };
    }
  | {
      kind: "session";
      strike: SessionStrike | null;
      refund: SessionNoShowRefund | null;
    }
> {
  const expertProfileId =
    occ.appointment.consultation?.consultationPlan.expertProfileId;
  if (!expertProfileId) {
    throw sessionVoidRefusal({ reason: "BOOKING_MISSING" }, now);
  }
  const strike: SessionStrike = {
    expertProfileId,
    organizationId: occ.appointment.organizationId,
    cause: "EXPERT_NO_SHOW",
    appointmentId: occ.appointmentId,
    occurrenceIds: [occ.id],
  };
  if (occ.completionStatus === "VOIDED") {
    if (occ.outcome === "HOST_ABSENT" && occ.outcomeConfirmedAt !== null) {
      return { kind: "session", strike: null, refund: null };
    }
    await refuseDuringOutage(tx, occ);
    return { kind: "session", strike, refund: await sessionRefundNow(tx, occ) };
  }
  const judged = await readOperatorNoShowClaim(tx, occ.id);
  if ("bar" in judged) {
    const refusal = sessionVoidRefusal(judged.bar, now);
    if (refusal) throw refusal;
    await refuseDuringOutage(tx, occ);
    return { kind: "session", strike, refund: await sessionRefundNow(tx, occ) };
  }
  await parkAsNoShowProposal(tx, occ, args, now);
  const afterCommit = await runNoShowClaim(
    tx,
    judged.claim,
    args.actorUserId,
    now,
  );
  return {
    kind: "claimed",
    result: {
      before: { completionStatus: occ.completionStatus, outcome: occ.outcome },
      after: {
        completionStatus: OccurrenceCompletionStatus.CANCELLED,
        outcome: args.outcome,
      },
      afterCommit,
    },
  };
}

/**
 * Owes the booking's full refund in the door's transaction and settles the voided session with it,
 * so the day-14 sweep's cohort (`seatsSettledAt: null`) never holds it. Answers the drive to run
 * after the commit; the owed marker is durable, so the owed-refund sweep retries a lost drive.
 */
async function oweSessionRefund(
  tx: Tx,
  occ: OverturnRow,
  refund: SessionNoShowRefund,
  now: Date,
): Promise<() => Promise<void>> {
  const { held } = await oweSessionNoShowRefundTx(tx, refund);
  const { count } = await tx.appointmentOccurrence.updateMany({
    where: { id: occ.id, completionStatus: "VOIDED", seatsSettledAt: null },
    data: { seatsSettledAt: now },
  });
  if (count === 0) {
    throw new OpsRefusal("SESSION_MOVED", "This session changed; reload.");
  }
  return async () => {
    const failures = createRunFailureReporter("admin");
    try {
      await settleSessionNoShowRefund(refund, held, { errors: [], failures });
    } finally {
      failures.flush();
    }
  };
}

/** Stages the reviewed notice in the overturn's transaction; `assertUnmoved` has held the row to the verdict it was rendered for. */
async function stageReviewedNotices(
  tx: Tx,
  occ: Pick<OverturnRow, "outcome">,
  args: OverturnArgs,
): Promise<StagedOutcomeNotices | null> {
  const notices = args.review?.notices;
  return notices && isNegativeOverturn(occ.outcome, args.outcome)
    ? stageOutcomeNotices(tx, notices)
    : null;
}

/** The door chose its notice on the verdict it read before the lock; one that changed since is the operator's to read again. */
function assertUnmoved(
  occ: Pick<OverturnRow, "outcome">,
  review: OverturnArgs["review"],
): void {
  if (review && review.from !== occ.outcome) {
    throw new OpsRefusal("SESSION_MOVED", "This session changed; reload.");
  }
}

/** Attempts the staged reviewed notice once the overturn has committed. */
async function flushReviewedNotices(
  notices: StagedOutcomeNotices | null,
): Promise<void> {
  if (!notices) return;
  await flushNotificationsAfter(
    {
      bells: notices.bells,
      emails: [{ rows: notices.emails, emailType: "SESSION_OUTCOME_REVIEWED" }],
    },
    "session.set-outcome",
  );
}

/**
 * A void the learner's cancel had priced on its terms, now ruled one that is owed in full (an outage or the expert's
 * absence), owes what the cancel left of its share, under the session's own key.
 */
async function oweRestOfShareTx(
  tx: Tx,
  occ: OverturnRow,
  outcome: OccurrenceOutcome,
): Promise<RefundOwedMarker | null> {
  const { mentorship: plan, mentorshipId } = occ.appointment;
  const close =
    plan && mentorshipId
      ? await readPlanClose(
          tx,
          { mentorshipId, status: plan.status },
          occ.appointmentId,
        )
      : null;
  if (!close?.cancel) return null;
  const short = await lateOutageShortfall(tx, occ, close, {
    paymentId: close.cancel.paymentId,
    sessionsTotal: close.cancel.quote.sessionsTotal,
  });
  if (short.kind !== "owed") return null;
  const marker: RefundOwedMarker = {
    paymentId: short.paymentId,
    amountPaise: short.amountPaise,
    key: occurrenceRefundKey(occ.id, short.paymentId),
    reason: `a session of a cancelled plan ruled ${outcome === "HOST_ABSENT" ? "missed by the expert" : "lost to a platform problem"}, the rest of its share of the price`,
  };
  // Another refund still owed on the payment goes first; nothing is ruled until it is done.
  if (!(await stampRefundOwed(tx, marker))) {
    throw await heldMarkerRefusal(
      tx,
      marker.paymentId,
      { occurrenceId: occ.id },
      "session",
    );
  }
  return marker;
}

/** The pay the refund already took or left follows the corrected ruling, in the ruling's own transaction. */
async function followRuling(
  tx: Tx,
  appointmentId: string,
  now: Date,
): Promise<void> {
  try {
    await followSessionRuling(tx, appointmentId, now);
  } catch (error) {
    if (!(error instanceof SessionPayInFlightError)) throw error;
    throw new OpsRefusal(
      "SESSION_PAY_ON_ITS_WAY",
      "The pay for this session is on its way to the bank, so who was at fault can't change yet. Nothing was changed. Try again once the bank has answered.",
    );
  }
}

/** Overturn one past session's outcome; the status follows the outcome. */
export async function setSessionOutcome(tx: Tx, args: OverturnArgs) {
  const now = args.now ?? new Date();
  const occ = await tx.appointmentOccurrence.findUnique({
    where: { id: args.occurrenceId },
    select: OVERTURN_SELECT,
  });
  assertDecided(occ, now);
  assertUnmoved(occ, args.review);
  // A plan's or a class's tranche lock comes before any row lock or write in this transaction, then the booking's payments.
  if (occ.appointment.mentorship || occ.appointment.classId) {
    await lockPlanTranches(tx, occ.appointmentId);
    await lockBookingPayments(tx, occ.appointmentId);
  }
  // A void whose fault changes can move the pay of its booking, so its payments are locked before any other row.
  if (
    occ.completionStatus === "VOIDED" &&
    !occ.appointment.mentorship &&
    !occ.appointment.classId
  ) {
    await lockBookingPayments(tx, occ.appointmentId);
  }
  let strike: SessionStrike | null = null;
  let refund: SessionNoShowRefund | null = null;
  if (args.outcome === "HOST_ABSENT" && occ.appointment.consultation) {
    const decided = await decideConsultationNoShow(tx, occ, args, now);
    if (decided.kind === "claimed") {
      const reviewed = await stageReviewedNotices(tx, occ, args);
      const { afterCommit: settleClaim, ...claimed } = decided.result;
      return {
        ...claimed,
        afterCommit: async () => {
          await settleClaim();
          await flushReviewedNotices(reviewed);
        },
      };
    }
    ({ strike, refund } = decided);
  }
  const to = COMPLETION_FOR_OUTCOME[args.outcome];
  // #1834 — the door's fromIn is the row's own status, so the map is asked here.
  if (
    to !== occ.completionStatus &&
    !OCCURRENCE_COMPLETION_ALLOWED_FROM[to].includes(occ.completionStatus)
  ) {
    throw new OpsRefusal(
      "TRANSITION_NOT_ALLOWED",
      `A ${occ.completionStatus.toLowerCase()} session cannot be given this outcome.`,
    );
  }
  // Restoring a void to a non-miss: its unstarted make-up is no longer owed, cancelled in this
  // transaction; a started or held make-up still refuses the correction below.
  const makeUp =
    occ.completionStatus === "VOIDED" && to !== "VOIDED"
      ? await cancelUnstartedMakeUp(tx, {
          appointmentId: occ.appointmentId,
          sourceOccurrenceId: occ.id,
          ordinal: occ.ordinal,
          now,
          actorUserId: args.actorUserId,
        })
      : null;
  if (occ.completionStatus === "VOIDED" && to !== "VOIDED") {
    await assertUnvoidable(tx, occ);
  }
  // A plan that has ended or been cancelled has settled its money, counting this session as held.
  // An expert absence is still recorded on it, and any void of a session a cancel left waiting for
  // its verdict: the void is written settled, and its own refund pays the session once, so no
  // settlement sweep pays it again.
  const plan = occ.appointment.mentorship;
  const closedPlanVoid =
    to === "VOIDED" &&
    occ.completionStatus !== "VOIDED" &&
    !!plan &&
    plan.status !== "APPROVED";
  const leftWaiting =
    plan?.status === "CANCELLED" && occ.completionStatus === "UNVERIFIED";
  if (closedPlanVoid && args.outcome !== "HOST_ABSENT" && !leftWaiting) {
    throw new OpsRefusal(
      "PLAN_SETTLED",
      "This plan has already ended or been cancelled, so its sessions can no longer be voided, except to record that the expert was absent.",
    );
  }
  const voided =
    to === occ.completionStatus
      ? await relabel(tx, occ, args, now)
      : await moveStatus(tx, occ, args, to, now, closedPlanVoid);
  // Once per session: the write above is a compare-and-set on the status, outcome and stamp read,
  // and a session read as already confirmed expert absent carries no strike to write.
  if (strike) await recordExpertStrike(tx, strike);
  const openVoid =
    occ.completionStatus === "VOIDED" && !isSettleableVoidVerdict(occ);
  let prior: PriorVerdict = "final";
  if (openVoid) prior = "open";
  else if (closedPlanVoid) prior = "held";
  // A void the learner's cancel had already priced, now one that is owed in full, owes the rest of its share.
  const lateOutage =
    occ.completionStatus === "VOIDED" &&
    !openVoid &&
    isOwedInFull(args.outcome) &&
    plan?.status === "CANCELLED"
      ? await oweRestOfShareTx(tx, occ, args.outcome)
      : null;
  // A plan's expert absence, now confirmed by the operator, extends the plan and strikes once. Any other void of a
  // session a cancelled plan had left waiting owes its share.
  let planNoShow: PlanNoShowApplied | null = null;
  if (to === "VOIDED" && plan) {
    if (args.outcome === "HOST_ABSENT") {
      planNoShow = await applyPlanNoShow(
        tx,
        occ.id,
        now,
        prior,
        lateOutage !== null,
      );
    } else if (prior !== "final") {
      planNoShow = await oweCancelledPlanVoidTx(tx, occ.id);
    }
  }
  // An expert's absence from a webinar or a trial strikes once, frees a trial's pair and refunds a paid one.
  const hostMiss =
    to === "VOIDED" && args.outcome === "HOST_ABSENT"
      ? await applyEventHostMissTx(tx, { occurrenceId: occ.id, now })
      : null;
  // A plan session ops moved settles its cycle as a verdict does: the weeks it matures, and the week's notice unless
  // already claimed. After the absence, which may extend the window the next sessions are placed in.
  const cycle =
    to !== occ.completionStatus && plan
      ? await settleRuledCycle(tx, occ.appointmentId, now)
      : null;
  const driveRefund = refund
    ? await oweSessionRefund(tx, occ, refund, now)
    : null;
  if (occ.appointment.classId) {
    // A ruling is final as it is written, so a learner who left is owed the session's share with it.
    if (to === "VOIDED") await oweReleasedSeats(tx, occ, args.outcome);
    await settleCancelledClassMissTx(tx, occ.id);
    if (occ.completionStatus === "VOIDED") {
      await withdrawReliabilityFlag(tx, occ.appointmentId, now);
    }
    // The ruling may have held or un-held the session: each seat's shares take the dates it stands at now.
    if (to !== occ.completionStatus) {
      await dateClassSeatPay(tx, { appointmentId: occ.appointmentId, now });
    }
  }
  if (occ.completionStatus === "VOIDED" && to === "VOIDED") {
    await followRuling(tx, occ.appointmentId, now);
  }
  const reviewed = await stageReviewedNotices(tx, occ, args);
  return {
    before: { completionStatus: occ.completionStatus, outcome: occ.outcome },
    after: { completionStatus: to, outcome: args.outcome },
    // The class void's, the cancelled make-up's and the review's notices and the owed refund's drive, once the caller's transaction commits.
    afterCommit:
      voided ||
      makeUp?.bells.length ||
      driveRefund ||
      lateOutage ||
      reviewed ||
      planNoShow ||
      hostMiss ||
      cycle
        ? async () => {
            if (voided) await flushClassVoidNotices(voided);
            if (cycle) {
              await flushNotificationsAfter(
                {
                  bells: cycle.bells,
                  emails: [
                    { rows: cycle.emails, emailType: "MENTORSHIP_RENEWED" },
                  ],
                },
                "session.set-outcome.cycle",
              );
            }
            await finishPlanNoShow(planNoShow, "plan-no-show");
            await finishEventHostMiss(hostMiss);
            if (makeUp?.bells.length) {
              await flushNotificationsAfter(
                { bells: makeUp.bells },
                "session.set-outcome.make-up-cancelled",
              );
            }
            await driveRefund?.();
            // A failed drive stays on its marker for the retry sweep.
            if (lateOutage) await driveRefundOwed(lateOutage);
            await flushReviewedNotices(reviewed);
          }
        : undefined,
  };
}

/**
 * The door's entry: under the appointment lock the settle sweep holds, so an
 * un-void and that session's refund cannot both win.
 */
export async function overturnSessionOutcome(args: {
  occurrenceId: string;
  outcome: OccurrenceOutcome;
  actorUserId: string;
}) {
  const occ = await prisma.appointmentOccurrence.findUnique({
    where: { id: args.occurrenceId },
    select: {
      appointmentId: true,
      startsAt: true,
      endsAt: true,
      outcome: true,
    },
  });
  if (!occ) {
    throw new OpsRefusal("SESSION_NOT_FOUND", "No such session.", 404);
  }
  // Keys the reviewed notice only; the overturn reads its own clock under the lock.
  const reviewedAt = new Date();
  const from = occ.outcome;
  const notices = isNegativeOverturn(from, args.outcome)
    ? await prepareReviewedOutcomeNotices({
        occurrenceId: args.occurrenceId,
        appointmentId: occ.appointmentId,
        startsAt: occ.startsAt,
        endsAt: occ.endsAt,
        outcome: args.outcome,
        reviewedAt,
      }).catch((err: unknown) => {
        // A negative verdict is never changed with nobody told: refused before the lock, reported once.
        reportSentryError(err, {
          subsystem: "booking",
          op: "session.set-outcome.reviewed-notice",
          extra: { occurrenceId: args.occurrenceId },
        });
        throw new OpsRefusal(
          "NOTICE_UNPREPARED",
          "We couldn't prepare the notice both sides get, so the outcome was not changed. Try again.",
          503,
        );
      })
    : null;
  const { afterCommit, ...result } = await withAppointmentLock(
    occ.appointmentId,
    () =>
      prisma.$transaction((tx) =>
        setSessionOutcome(tx, {
          ...args,
          review: { from, notices },
        }),
      ),
  );
  await afterCommit?.();
  return result;
}

/**
 * Confirms a negative verdict as it stands, under the appointment lock the
 * overturn takes. Sets only the stamp, by CAS from null, so `outcomeAt` keeps its time.
 */
/** Runs in the door's transaction, so the stamp commits only with its audit row; the CAS needs no lock. */
export async function confirmSessionOutcome(
  tx: Tx,
  args: {
    occurrenceId: string;
    outcome: OccurrenceOutcome;
    actorUserId?: string | null;
    now?: Date;
  },
): Promise<{
  before: Prisma.InputJsonValue;
  after: { outcome: OccurrenceOutcome; outcomeConfirmedAt: string };
  afterCommit?: () => Promise<unknown>;
}> {
  const now = args.now ?? new Date();
  const { outcome } = args;
  if (!isNegativeMoneyOutcome(outcome)) {
    throw new OpsRefusal(
      "OUTCOME_NOT_CONFIRMABLE",
      "Only a host-absent, cut-short or learner-absent verdict needs a confirmation.",
    );
  }
  const proposal =
    outcome === "HOST_ABSENT"
      ? await tx.appointmentOccurrence.findFirst({
          where: { id: args.occurrenceId, ...PROPOSED_EXPERT_NO_SHOW },
          select: { id: true },
        })
      : null;
  if (proposal) return confirmNoShowProposal(tx, args.occurrenceId, args, now);
  const booked = await tx.appointmentOccurrence.findUnique({
    where: { id: args.occurrenceId },
    select: {
      appointmentId: true,
      appointment: { select: { classId: true, mentorshipId: true } },
    },
  });
  // A cancel holds the same lock, so it either prices this void as final or leaves it to this confirmation.
  if (booked?.appointment.classId ?? booked?.appointment.mentorshipId) {
    await lockBookingPayments(tx, booked.appointmentId);
  }
  const { count } = await tx.appointmentOccurrence.updateMany({
    where: {
      id: args.occurrenceId,
      outcome,
      outcomeConfirmedAt: null,
      deletedAt: null,
      // A parked UNVERIFIED verdict is decided through set-outcome, not confirmed as it stands.
      completionStatus: { in: ["COMPLETED", "VOIDED"] },
    },
    data: { outcomeConfirmedAt: now },
  });
  if (count === 0) {
    const exists = await tx.appointmentOccurrence.findUnique({
      where: { id: args.occurrenceId },
      select: { id: true },
    });
    if (!exists) {
      throw new OpsRefusal("SESSION_NOT_FOUND", "No such session.", 404);
    }
    throw new OpsRefusal("SESSION_MOVED", "This session changed; reload.");
  }
  // A confirmed class void now counts toward the exit right and the reliability flag.
  const stamped = await tx.appointmentOccurrence.findUnique({
    where: { id: args.occurrenceId },
    select: {
      completionStatus: true,
      appointmentId: true,
      ordinal: true,
      voidedAt: true,
      appointment: { select: { classId: true, mentorshipId: true } },
    },
  });
  const isVoid = stamped?.completionStatus === "VOIDED";
  if (isVoid && stamped.appointment.classId) {
    await settleCancelledClassMissTx(tx, args.occurrenceId);
    await oweReleasedSeats(
      tx,
      {
        id: args.occurrenceId,
        appointmentId: stamped.appointmentId,
        ordinal: stamped.ordinal,
        voidedAt: stamped.voidedAt,
        outcome,
      },
      outcome,
    );
  }
  const voided =
    isVoid && stamped.appointment.classId
      ? await onClassVoidConfirmed(tx, {
          appointmentId: stamped.appointmentId,
          occurrenceId: args.occurrenceId,
          confirmedAt: now,
        })
      : null;
  // A plan's confirmed expert absence extends the plan and strikes once; any other void owes its share on a cancelled plan.
  let planNoShow: PlanNoShowApplied | null = null;
  if (isVoid && stamped.appointment.mentorshipId) {
    planNoShow =
      outcome === "HOST_ABSENT"
        ? await applyPlanNoShow(tx, args.occurrenceId, now, "open")
        : await oweCancelledPlanVoidTx(tx, args.occurrenceId);
  }
  const hostMiss =
    isVoid && outcome === "HOST_ABSENT"
      ? await applyEventHostMissTx(tx, {
          occurrenceId: args.occurrenceId,
          now,
        })
      : null;
  return {
    before: { outcome, outcomeConfirmedAt: null },
    after: { outcome, outcomeConfirmedAt: now.toISOString() },
    ...((voided || planNoShow || hostMiss) && {
      afterCommit: async () => {
        await flushClassVoidNotices(voided);
        await finishPlanNoShow(planNoShow, "plan-no-show");
        await finishEventHostMiss(hostMiss);
      },
    }),
  };
}

/** An expert no-show proposal: confirming it runs the no-show claim in the door's transaction, the refund after the commit. */
async function confirmNoShowProposal(
  tx: Tx,
  occurrenceId: string,
  args: { actorUserId?: string | null },
  now: Date,
) {
  const claim = await readNoShowClaim(tx, occurrenceId);
  if (!claim) {
    throw new OpsRefusal(
      "NO_SHOW_NOT_CLAIMABLE",
      "This booking no longer qualifies for the no-show refund; decide it with Set outcome.",
    );
  }
  const afterCommit = await runNoShowClaim(
    tx,
    claim,
    args.actorUserId ?? null,
    now,
  );
  return {
    before: { outcome: "HOST_ABSENT", outcomeConfirmedAt: null },
    after: {
      outcome: "HOST_ABSENT" as const,
      outcomeConfirmedAt: now.toISOString(),
    },
    afterCommit,
  };
}

/** Ops may ask Stream again until this many days after the session; Stream drops the detail after 90. */
export const ATTENDANCE_REREAD_DAYS = 80;

/** The re-read's whole Stream read must answer within this, leaving the request its ops audit write inside the ~26 s edge limit. */
export const REREAD_SETTLE_BUDGET_MS = 12_000;

const rereadDeadline = (endsAt: Date) =>
  new Date(endsAt.getTime() + ATTENDANCE_REREAD_DAYS * 86_400_000);

export type AttendanceReread = {
  result: AttendanceSettlement["kind"];
  /** What the classifier makes of the stored record; ops apply it through `session.set-outcome`. */
  verdict: {
    outcome: OccurrenceOutcome;
    deliveredMinutes: number | null;
    lostMinutes: number | null;
  } | null;
};

/**
 * Runs the same settle step the sweep runs for one session and answers the
 * verdict its stored record gives. It writes only the snapshot: the outcome,
 * and any money it moves, stays with the set-outcome door.
 */
export async function rereadSessionAttendance(args: {
  occurrenceId: string;
  now?: Date;
  /** Epoch ms by which every Stream read must answer; defaults to the request's budget. */
  deadlineAt?: number;
}): Promise<AttendanceReread> {
  const now = args.now ?? new Date();
  const deadlineAt = args.deadlineAt ?? Date.now() + REREAD_SETTLE_BUDGET_MS;
  const occ = await prisma.appointmentOccurrence.findUnique({
    where: { id: args.occurrenceId },
    select: {
      id: true,
      startsAt: true,
      endsAt: true,
      meeting: { select: SETTLE_MEETING_SELECT },
      appointment: { select: SESSION_HOSTS_SELECT },
    },
  });
  if (!occ) throw new OpsRefusal("SESSION_NOT_FOUND", "No such session.", 404);
  if (!occ.meeting) {
    throw new OpsRefusal(
      "SESSION_HAD_NO_CALL",
      "This session had no video call, so Stream holds no record of it.",
    );
  }
  if (now > rereadDeadline(occ.endsAt)) {
    throw new OpsRefusal(
      "STREAM_RECORD_GONE",
      `Stream keeps a call's participant record for 90 days; a re-read is offered for ${ATTENDANCE_REREAD_DAYS}.`,
    );
  }
  const settled = await settleOccurrenceAttendance(
    { occurrenceId: occ.id, endsAt: occ.endsAt, meeting: occ.meeting },
    { now, deadlineAt },
  );
  if (settled.kind !== "settled")
    return { result: settled.kind, verdict: null };
  const room = await readRoomEnd(occ.meeting.id);
  const verdict = classifySessionOutcome({
    startsAt: occ.startsAt,
    endsAt: occ.endsAt,
    hostUserIds: sessionHostUserIds(occ.appointment, occ),
    intervals: settled.intervals,
    meeting: room && { endedAt: room.endedAt, endedReason: room.endedReason },
    maintenanceWindows: await readOutageWindows(prisma, occ.startsAt),
  });
  return {
    result: "settled",
    verdict: {
      outcome: verdict.outcome,
      deliveredMinutes: verdict.deliveredMinutes,
      lostMinutes: verdict.lostMinutes,
    },
  };
}

const NEEDS_HUMAN_ROW_SELECT = {
  id: true,
  appointmentId: true,
  startsAt: true,
  endsAt: true,
  outcomeAt: true,
  outcomeConfirmedAt: true,
  completionStatus: true,
  outcome: true,
  deliveredMinutes: true,
  lostMinutes: true,
  meeting: { select: { endedReason: true } },
  appointment: { select: APPOINTMENT_HEADLINE_SELECT },
} satisfies Prisma.AppointmentOccurrenceSelect;

/** The ORDER BY for a whitelisted sort; nullable columns put their nulls last, and id keeps pages stable. */
function needsHumanOrderBy(
  sort: NeedsHumanSort,
): Prisma.AppointmentOccurrenceOrderByWithRelationInput[] {
  const { dir } = sort;
  let first: Prisma.AppointmentOccurrenceOrderByWithRelationInput;
  if (sort.key === "outcomeAt") {
    first = { outcomeAt: { sort: dir, nulls: "last" } };
  } else if (sort.key === "lostMinutes") {
    first = { lostMinutes: { sort: dir, nulls: "last" } };
  } else if (sort.key === "startsAt") {
    first = { startsAt: dir };
  } else {
    first = { endsAt: dir };
  }
  return [first, { id: "asc" }];
}

const personOf = (u: HeadlineUser | null) =>
  u ? { id: u.id, name: u.name, email: u.email } : null;

/** The counted disputes and agreements on each negative verdict of the page; no read when there is none. */
async function readPageReports(
  rows: {
    id: string;
    startsAt: Date;
    endsAt: Date;
    outcome: OccurrenceOutcome | null;
    outcomeAt: Date | null;
  }[],
): Promise<Map<string, NeedsHumanReport[]>> {
  const byId = new Map(rows.map((r) => [r.id, r]));
  const ids = rows
    .filter((r) => isNegativeMoneyOutcome(r.outcome) && r.outcomeAt)
    .map((r) => r.id);
  const out = new Map<string, NeedsHumanReport[]>();
  if (ids.length === 0) return out;
  // The case's own timestamps are top-level, so a join reads them as stored.
  const cases = await prisma.supportCase.findMany({
    relationLoadStrategy: "join",
    where: {
      appointmentOccurrenceId: { in: ids },
      deletedAt: null,
      flowReason: { in: CLASSIFIED_REPORT_REASONS },
    },
    orderBy: [{ flowReasonAt: "asc" }, { id: "asc" }],
    select: {
      ...OUTCOME_REPORT_FIELDS,
      appointmentOccurrenceId: true,
      occurrence: {
        select: { appointment: { select: REPORT_PARTIES_SELECT } },
      },
    },
  });
  for (const c of cases) {
    const row = c.appointmentOccurrenceId
      ? byId.get(c.appointmentOccurrenceId)
      : undefined;
    if (
      !row?.outcomeAt ||
      !c.occurrence ||
      !isNegativeMoneyOutcome(row.outcome)
    )
      continue;
    const effect = countedEffect(c, {
      outcome: row.outcome,
      endsAt: row.endsAt,
      windowClosesAt: reportWindowClosesAt(row.outcomeAt),
      ...reportParties(c.occurrence.appointment, row),
    });
    const side = reasonSide(c.flowReason);
    const reason = SupportFlowReasonEnum.safeParse(c.flowReason);
    if (!effect || !side || !reason.success) continue;
    out.set(row.id, [
      ...(out.get(row.id) ?? []),
      { caseId: c.id, side, reason: reason.data },
    ]);
  }
  return out;
}

/**
 * Sessions only a human can decide: an INCONCLUSIVE verdict, a consultation
 * host no-show the detector declined, a call the maintenance drain cut, a
 * voided paid trial nobody has refunded, a negative verdict whose window closed
 * unconfirmed, and one a participant reported on. None of them moves money on
 * its own. One page in three statements: the list, its count and one batched
 * user read, plus one report read when the page holds a negative verdict.
 */
export async function readSessionsNeedingHuman({
  page = 1,
  sort = NEEDS_HUMAN_DEFAULT_SORT,
  now = new Date(),
}: {
  page?: number;
  sort?: NeedsHumanSort;
  now?: Date;
} = {}): Promise<NeedsHumanPage> {
  const where = needsHumanWhere(now);
  const [rows, total] = await Promise.all([
    prisma.appointmentOccurrence.findMany({
      relationLoadStrategy: "join",
      where,
      orderBy: needsHumanOrderBy(sort),
      skip: (page - 1) * NEEDS_HUMAN_PAGE_SIZE,
      take: NEEDS_HUMAN_PAGE_SIZE,
      select: NEEDS_HUMAN_ROW_SELECT,
    }),
    prisma.appointmentOccurrence.count({ where }),
  ]);
  const userIds = headlineUserIds(rows.map((r) => r.appointment));
  const [users, reports] = await Promise.all([
    userIds.length > 0
      ? prisma.user.findMany({
          where: { id: { in: userIds } },
          select: { id: true, name: true, email: true, image: true },
        })
      : [],
    readPageReports(rows),
  ]);
  const usersById = new Map(users.map((u) => [u.id, u]));
  const items = rows.map((row) => {
    const headline = appointmentHeadline(row.appointment, usersById);
    return {
      id: row.id,
      appointmentId: row.appointmentId,
      startsAt: row.startsAt.toISOString(),
      endsAt: row.endsAt.toISOString(),
      outcomeAt: row.outcomeAt?.toISOString() ?? null,
      completionStatus: row.completionStatus,
      outcome: row.outcome,
      lostMinutes: row.lostMinutes,
      // A sidecar CHECK keeps the column to the known reasons.
      endedReason:
        meetingEndReasonSchema.safeParse(row.meeting?.endedReason).data ?? null,
      aged: isAgedNeedsHuman(row, now),
      // Stays offered once settled: a settled re-read only recomputes the verdict from the stored rows.
      canRereadAttendance: !!row.meeting && now <= rereadDeadline(row.endsAt),
      // An applied negative verdict nobody confirmed, or a consultation's proposed no-show; other parked rows use set-outcome.
      canConfirm:
        isNegativeMoneyOutcome(row.outcome) &&
        row.outcomeConfirmedAt === null &&
        (row.completionStatus !== "UNVERIFIED" ||
          (row.outcome === "HOST_ABSENT" &&
            row.appointment.appointmentType === "CONSULTATION")),
      reports: reports.get(row.id) ?? [],
      booking: {
        type: row.appointment.appointmentType,
        title: headline.title,
        expert: personOf(headline.expert),
        learner: personOf(headline.learner),
        attendeeLabel: headline.attendeeLabel,
        removed: row.appointment.deletedAt !== null,
      },
    };
  });
  return { items, total, page, pageSize: NEEDS_HUMAN_PAGE_SIZE };
}
