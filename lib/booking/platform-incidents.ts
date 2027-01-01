/**
 * A declared platform incident voids every booked session it overlaps and owes
 * each learner a remedy: one IncidentRemedy row per seat and session, applied
 * by the settle-platform-incidents sweep once its dueAt passes.
 */

import { planPricing } from "@/lib/payments/billing/plan-payers-read";
import { settleCloseWithoutRefund } from "@/lib/payments/billing/removed-sessions";
import { NOT_DRAFT_EVENT } from "@/utils/scheduling-engine/occupancyPolicy";
import { seatHeldSession, seatJoinedAt } from "@/lib/booking/seat-session";
import { dateClassSeatPay } from "@/lib/payments/payouts/class-seat-pay";
import {
  IncidentRemedyKind,
  OccurrenceCompletionStatus,
  Prisma,
} from "@prisma/client";
import { z } from "zod";

import prisma, { type Tx } from "@/lib/prisma";
import { recordSystemEvent } from "@/lib/enterprise/system-events";
import {
  paymentsRefundedForSession,
  voidRefundExists,
} from "@/lib/backoffice/session-outcomes";
import {
  AppointmentBusyError,
  BookingLockUnavailableError,
  SWEEP_LOCK_RETRY_CONFIG,
  withAppointmentLock,
} from "@/utils/appointmentlock";
import { isFreeCreditIntent } from "@/lib/payments/funding-rail";
import {
  REFUNDABLE_BALANCE_SELECT,
  owedBalancePaise,
} from "@/lib/payments/refundable-balance";
import { stampRefundOwed } from "@/lib/payments/operations/refund-owed";
import { coverWithGoodwill } from "@/lib/payments/operations/goodwill-cost";
import {
  isCompletedOccurrence,
  sessionsTotalOf,
  mentorshipIsOver,
  mentorshipPlanEnd,
  sessionShareOf,
} from "./entitlement";
import {
  INCIDENT_NO_SHOW_CLAIM_PREFIX,
  incidentRefundKey,
} from "./incident-keys";
import { refundSettlesPaise, storedSessionsSold } from "./class-series";
import { reportSeatSessionsUnknownFrom } from "./seat-sessions-unknown";
import { lateOutageShortfall } from "./late-outage";
import { moveRenewalToPlanEnd } from "./renewal-window";
import { readPlanClose, type PlanClose } from "./plan-cancel-quote";
import { SessionPayInFlightError } from "@/lib/payments/operations/corrected-fault";
import { CLAIMED_SESSION } from "@/lib/payments/operations/platform-miss";
import { followSessionRuling } from "./corrected-ruling";
import { goodwillRoomPaise, lockBookingPayments } from "./plan-advances";
import { takenOffByName, takeRefundedSessionOff } from "./plan-refund";
import { settleCancelledClassMissTx } from "./cancelled-class-miss";
import { releasedSeatsOwed, stampReleasedSeats } from "./released-seat-outage";
import {
  onClassSessionVoided,
  prepareClassVoidEmail,
  withdrawReliabilityFlag,
} from "./class-sessions";
import { isSettleableVoidVerdict } from "./misses";
import { LIVE_PARTICIPANT_STATUSES } from "./participants";
import { flushClassVoidNotices } from "./session-outcome-sweep";
import { lockPlanTranches, redateTranchesAfterVoid } from "./mentorship-cycle";
import {
  LIVE_MENTORSHIP_STATUSES,
  transitionOccurrenceCompletion,
} from "./transitions";

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
const MAX_INCIDENT_HOURS = 24;
const INCIDENT_LOOKBACK_DAYS = 7;
/** A consultation or paid trial is refunded this long after its remedy row is written. */
const INCIDENT_REFUND_DELAY_MS = 48 * HOUR_MS;
/** A mentorship voided by an incident gets this much more plan time per session. */
const INCIDENT_PLAN_EXTENSION_MS = 7 * DAY_MS;
/** Re-reads an extension makes when a concurrent end move wins its CAS. */
const EXTENSION_CAS_ATTEMPTS = 3;
/** A session must be this far past its end before the incident pass voids it. */
const RETRO_BUFFER_MS = HOUR_MS;

/** The window an operator may declare: past, within the last 7 days, at most 24 h long. */
export function incidentWindowSchema(now: Date) {
  return z
    .object({ startsAt: z.coerce.date(), endsAt: z.coerce.date() })
    .superRefine((w, ctx) => {
      const issue = (message: string) =>
        ctx.addIssue({ code: z.ZodIssueCode.custom, message });
      if (w.startsAt >= w.endsAt)
        issue("The window must start before it ends.");
      if (w.endsAt > now)
        issue("Only a window that has already ended can be declared.");
      if (
        w.endsAt.getTime() <
        now.getTime() - INCIDENT_LOOKBACK_DAYS * DAY_MS
      ) {
        issue("The window must have ended within the last 7 days.");
      }
      if (
        w.endsAt.getTime() - w.startsAt.getTime() >
        MAX_INCIDENT_HOURS * HOUR_MS
      ) {
        issue("A window can be at most 24 hours long.");
      }
    });
}

type IncidentWindow = z.infer<ReturnType<typeof incidentWindowSchema>>;

/** Records the incident; the same window declared again returns the first row. */
export async function declareIncident(
  tx: Pick<Tx, "platformIncident">,
  args: IncidentWindow & { reason: string; declaredByUserId: string },
): Promise<{ id: string; created: boolean }> {
  const where = {
    startsAt_endsAt: { startsAt: args.startsAt, endsAt: args.endsAt },
  };
  // ON CONFLICT DO NOTHING, so a concurrent duplicate never aborts the transaction.
  const { count } = await tx.platformIncident.createMany({
    data: [
      {
        startsAt: args.startsAt,
        endsAt: args.endsAt,
        reason: args.reason,
        declaredByUserId: args.declaredByUserId,
      },
    ],
    skipDuplicates: true,
  });
  const row = await tx.platformIncident.findUniqueOrThrow({
    where,
    select: { id: true },
  });
  return { id: row.id, created: count === 1 };
}

export interface IncidentRow {
  id: string;
  startsAt: Date;
  endsAt: Date;
}

/** Sessions whose booked interval overlaps the incident window. */
export const overlapsIncident = (incident: IncidentRow) =>
  ({
    // A free extra is owed no remedy, so an incident never voids one.
    appointment: { extraOfAppointmentId: null },
    startsAt: { lt: incident.endsAt },
    endsAt: { gt: incident.startsAt },
    isTentative: false,
    deletedAt: null,
    completionStatus: { in: [...VOIDABLE_FROM, "VOIDED"] },
    AND: [{ appointment: NOT_DRAFT_EVENT }],
  }) satisfies Prisma.AppointmentOccurrenceWhereInput;

/** The sessions an incident settles: those it overlaps that have no remedy yet, even from another window. */
export const settlesInIncident = (incident: IncidentRow) =>
  ({
    ...overlapsIncident(incident),
    incidentRemedies: { none: {} },
  }) satisfies Prisma.AppointmentOccurrenceWhereInput;

/** What {@link planIsExtendable} reads. */
const EXTENDABLE_SELECT = {
  status: true,
  deletedAt: true,
  planEndsAt: true,
  schedulingPeriodStartsAt: true,
  schedulingTimezone: true,
  mentorshipPlan: { select: { durationInMonths: true } },
} satisfies Prisma.MentorshipSelect;

/** Whether an incident may move the plan's end: choosing the remedy and applying it ask this one question. */
export function planIsExtendable(
  plan: Prisma.MentorshipGetPayload<{ select: typeof EXTENDABLE_SELECT }>,
  now: Date,
): boolean {
  return (
    plan.status === "APPROVED" &&
    !plan.deletedAt &&
    !mentorshipIsOver(plan, now)
  );
}

export const RETRO_SELECT = {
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
  appointment: {
    select: {
      organizationId: true,
      consultationId: true,
      mentorshipId: true,
      classId: true,
      webinarId: true,
      trial: { select: { id: true, paymentId: true } },
      mentorship: {
        select: {
          ...EXTENDABLE_SELECT,
          sessionsTotal: true,
          sessionsRefunded: true,
          mentorshipPlan: {
            select: { totalSessions: true, durationInMonths: true },
          },
        },
      },
      class: { select: { status: true } },
      participants: {
        where: { role: "LEARNER", status: { in: LIVE_PARTICIPANT_STATUSES } },
        select: {
          id: true,
          userId: true,
          paymentId: true,
          createdAt: true,
          holdStartedAt: true,
          sessionsSold: true,
        },
      },
      payments: {
        where: { paymentStatus: "SUCCEEDED", deletedAt: null },
        select: { id: true, userId: true },
      },
    },
  },
} satisfies Prisma.AppointmentOccurrenceSelect;

export type RetroOccurrence = Prisma.AppointmentOccurrenceGetPayload<{
  select: typeof RETRO_SELECT;
}> & {
  /** Set while the transaction that voids it as a platform problem has not written the void yet. */
  lostToPlatformAt?: Date;
};

type ClassVoid = Awaited<ReturnType<typeof onClassSessionVoided>> | null;

const VOIDABLE_FROM: ReadonlySet<OccurrenceCompletionStatus> = new Set([
  "SCHEDULED",
  "COMPLETED",
  "UNVERIFIED",
]);

/** The remedy kind a session's product owes, or null when no row is needed. */
function remedyKindFor(
  occ: RetroOccurrence,
  paymentId: string | null,
): IncidentRemedyKind | null {
  const appt = occ.appointment;
  if (appt.trial) {
    return appt.trial.paymentId ? "REFUND_AT_DUE" : "TRIAL_REOFFER";
  }
  if (appt.consultationId) return paymentId ? "REFUND_AT_DUE" : null;
  if (appt.mentorshipId) return "MENTORSHIP_EXTEND";
  if (appt.classId) return "CLASS_EXISTING";
  if (appt.webinarId) return paymentId ? "REFUND_NOW" : null;
  return null;
}

/** The live seats that held the session, each with its payment; pure. A paid class seat with no stored list is refused, never guessed. */
export function seatsThatHeld(occ: RetroOccurrence) {
  const appt = occ.appointment;
  return appt.participants.flatMap((seat) => {
    const paymentId =
      appt.trial?.paymentId ??
      seat.paymentId ??
      appt.payments.find((p) => p.userId === seat.userId)?.id ??
      null;
    const held =
      appt.classId && paymentId
        ? storedSessionsSold(seat).includes(occ.ordinal)
        : seatHeldSession(seat, { ...occ, isClass: !!appt.classId });
    return held ? [{ userId: seat.userId, paymentId }] : [];
  });
}

/** One row per seat that held the session; pure. */
export function remedyRowsFor(
  occ: RetroOccurrence,
  incidentId: string,
  now: Date,
): Prisma.IncidentRemedyCreateManyInput[] {
  return seatsThatHeld(occ).flatMap(({ userId, paymentId }) => {
    const kind = remedyKindFor(occ, paymentId);
    if (!kind) return [];
    return [
      {
        incidentId,
        occurrenceId: occ.id,
        userId,
        paymentId,
        kind,
        dueAt:
          kind === "REFUND_AT_DUE"
            ? new Date(now.getTime() + INCIDENT_REFUND_DELAY_MS)
            : now,
      },
    ];
  });
}

type RetroOutcome = "voided" | "relabelled" | "kept" | "skipped" | "lost";

/**
 * A plan that can no longer be extended (closed, or past its end), or a
 * cancelled class. Neither the plan extension nor the class make-up sweep can
 * repay a session voided there, so the incident owes its unit in cash itself.
 */
function settledParent(occ: RetroOccurrence, now: Date): boolean {
  const { mentorship, class: cls } = occ.appointment;
  if (mentorship) return !planIsExtendable(mentorship, now);
  return cls?.status === "CANCELLED";
}

/**
 * Whether the plan's own close already priced this void: a plan end, and any
 * cancel but the learner's, returned it at its full share, so cash here would be
 * a second refund; a learner's cancel may have left it short (`lateOutageRows`).
 * A void still waiting for its confirmation was left out of every close.
 */
async function closePricedVoid(
  tx: Pick<Tx, "bookingStatusHistory" | "systemEvent">,
  occ: RetroOccurrence,
): Promise<boolean> {
  if (!isSettleableVoidVerdict(occ)) return false;
  const close = occ.voidedAt ? await closeOf(tx, occ) : null;
  return !!close && !!occ.voidedAt && occ.voidedAt <= close.at;
}

/** When and how the session's plan closed; null while it is live, or off a plan. */
async function closeOf(
  tx: Pick<Tx, "bookingStatusHistory" | "systemEvent">,
  occ: RetroOccurrence,
): Promise<PlanClose | null> {
  const { mentorship: plan, mentorshipId } = occ.appointment;
  return plan && mentorshipId
    ? readPlanClose(
        tx,
        { mentorshipId, status: plan.status },
        occ.appointmentId,
      )
    : null;
}

/**
 * What a learner's cancel left the session short of its full share, stamped on
 * `tx` under the incident key: no row when nothing is short or only credit is,
 * null when such a cancel did not price it at all.
 */
async function lateOutageRows(
  tx: Tx,
  occ: RetroOccurrence,
  incidentId: string,
  now: Date,
): Promise<Prisma.IncidentRemedyCreateManyInput[] | null> {
  const close = await closeOf(tx, occ);
  if (!close?.cancel) return null;
  const short = await lateOutageShortfall(tx, occ, close, {
    paymentId: close.cancel.paymentId,
    sessionsTotal: close.cancel.quote.sessionsTotal,
  });
  if (short.kind === "not-priced") return null;
  if (short.kind !== "owed") return [];
  const { paymentId, userId, amountPaise } = short;
  const stamped = await stampRefundOwed(tx, {
    paymentId,
    amountPaise,
    key: incidentRefundKey(incidentId, occ.id, userId),
    reason: `platform incident ${incidentId}: one session of a cancelled plan, the rest of its share of the price`,
  });
  if (!stamped) throw new OtherRefundOwedError(paymentId, incidentId, occ.id);
  return [
    {
      incidentId,
      occurrenceId: occ.id,
      userId,
      paymentId,
      kind: "REFUND_NOW",
      dueAt: now,
    },
  ];
}

/** The payment still owes another door's refund, so this session's waits behind it. */
export class OtherRefundOwedError extends Error {
  constructor(paymentId: string, incidentId: string, occurrenceId: string) {
    super(
      `Payment ${paymentId} already owes another refund; incident ${incidentId} retries session ${occurrenceId}`,
    );
    this.name = "OtherRefundOwedError";
  }
}

/** The void's compare-and-set lost; thrown so the transaction rolls back every refund marker it stamped. */
class IncidentVoidLost extends Error {}

/** Whether the plan, once this session is void, has one left that was neither held nor taken off it by a refund; true off a plan. */
async function planOwesASession(
  tx: Pick<Tx, "appointmentOccurrence">,
  occ: RetroOccurrence,
): Promise<boolean> {
  const plan = occ.appointment.mentorship;
  if (!plan) return true;
  const held = await tx.appointmentOccurrence.count({
    where: {
      appointmentId: occ.appointmentId,
      id: { not: occ.id },
      deletedAt: null,
      completionStatus: { in: ["COMPLETED", "UNVERIFIED"] },
    },
  });
  return sessionsTotalOf(plan) - plan.sessionsRefunded - held > 0;
}

/**
 * The learner a settled plan billed for this session, owed its unit in cash
 * under the incident key, stamped on `tx`. A released plan seat held the
 * session when it was released after it started.
 * Null when a seat cannot be repaid in cash (credits restore whole or not at
 * all), so the session is kept for a human instead of voided, and nothing is stamped.
 */
async function stampSettledPlanRefunds(
  tx: Tx,
  occ: RetroOccurrence,
  incidentId: string,
  now: Date,
): Promise<Prisma.IncidentRemedyCreateManyInput[] | null> {
  const plan = occ.appointment.mentorship;
  const payments = await tx.payment.findMany({
    where: {
      appointmentId: occ.appointmentId,
      paymentStatus: "SUCCEEDED",
      deletedAt: null,
    },
    select: {
      id: true,
      userId: true,
      organizationId: true,
      amountPaise: true,
      createdAt: true,
      paymentIntent: true,
      goodwillCoveredPaise: true,
      refunds: { select: { amountPaise: true, status: true, purpose: true } },
      disputes: REFUNDABLE_BALANCE_SELECT.disputes,
    },
  });
  if (!plan || payments.length === 0) return [];
  if (!(await planOwesASession(tx, occ))) return [];
  const seats = await tx.appointmentParticipant.findMany({
    where: {
      appointmentId: occ.appointmentId,
      role: "LEARNER",
      OR: [
        { paymentId: { in: payments.map((p) => p.id) } },
        { paymentId: null, userId: { in: payments.map((p) => p.userId) } },
      ],
    },
    select: {
      id: true,
      userId: true,
      paymentId: true,
      status: true,
      createdAt: true,
      holdStartedAt: true,
      updatedAt: true,
    },
  });
  type Held = {
    payment: (typeof payments)[number];
    seat: (typeof seats)[number];
  };
  const held: Held[] = [];
  for (const payment of payments) {
    const seat = seats.find(
      (s) =>
        s.paymentId === payment.id ||
        (s.paymentId === null && s.userId === payment.userId),
    );
    if (!seat || occ.startsAt <= seatJoinedAt(seat, payment)) continue;
    // Support already refunded this very session when it took it off the plan.
    if ((await takenOffByName(tx, payment.id, [occ.id])).size > 0) continue;
    if (
      LIVE_PARTICIPANT_STATUSES.includes(seat.status) ||
      seat.updatedAt >= occ.startsAt
    ) {
      held.push({ payment, seat });
    }
  }
  // Every seat is checked before the first stamp, so a kept session carries no cash refund marker.
  if (held.some(({ payment }) => isFreeCreditIntent(payment.paymentIntent))) {
    return null;
  }
  const close = await closeOf(tx, occ);
  /** Money the closed plan already gave back towards this session comes off its price. */
  const stillOwedOf = async (h: Held) => {
    if (!close) {
      const pricing = await planPricing(tx, h.payment);
      const share =
        sessionShareOf(pricing.salePaise, 1, sessionsTotalOf(plan)) +
        pricing.takingOff(1, occ.id).adjustPaise;
      const unit = Math.min(
        share,
        owedBalancePaise(h.payment.amountPaise, h.payment),
      );
      await coverWithGoodwill(tx, {
        paymentId: h.payment.id,
        owedPaise: share,
        sendsPaise: unit,
        goodwillPaise: goodwillRoomPaise(h.payment),
        key: `outage:${occ.id}`,
        reason: "a plan session lost to a platform problem",
        lostToPlatformAt: occ.lostToPlatformAt,
      });
      return unit;
    }
    const short = await lateOutageShortfall(tx, occ, close, {
      paymentId: h.payment.id,
      sessionsTotal: sessionsTotalOf(plan),
    });
    return short.kind === "owed" ? short.amountPaise : 0;
  };
  const rows: Prisma.IncidentRemedyCreateManyInput[] = [];
  for (const { payment, seat } of held) {
    const owed = await stillOwedOf({ payment, seat });
    if (owed > 0) {
      const stamped = await stampRefundOwed(tx, {
        paymentId: payment.id,
        amountPaise: owed,
        key: incidentRefundKey(incidentId, occ.id, payment.userId),
        reason: `platform incident ${incidentId}: one session voided, refunded at its share of the price`,
      });
      if (!stamped) {
        throw new OtherRefundOwedError(payment.id, incidentId, occ.id);
      }
      if (occ.appointment.mentorshipId) {
        await takeRefundedSessionOff(tx, {
          mentorshipId: occ.appointment.mentorshipId,
          sessionsTotal: sessionsTotalOf(plan),
        });
      }
    }
    rows.push({
      incidentId,
      occurrenceId: occ.id,
      userId: payment.userId,
      paymentId: payment.id,
      kind: "REFUND_NOW",
      dueAt: now,
    });
  }
  return rows;
}

/**
 * What a session already voided on a plan that can no longer be extended is
 * still owed, decided and stamped on `tx`: its cash remedy rows, none when the
 * plan's own close returned its full share, or `credit` when the plan was bought wholly in
 * referral credit, which restores whole or not at all.
 */
export async function owePlanVoidInCash(
  tx: Tx,
  occ: RetroOccurrence,
  incidentId: string,
  now: Date,
): Promise<
  Prisma.IncidentRemedyCreateManyInput[] | "priced-by-close" | "credit"
> {
  if (await closePricedVoid(tx, occ)) {
    const late = await lateOutageRows(tx, occ, incidentId, now);
    return late?.length ? late : "priced-by-close";
  }
  return (await stampSettledPlanRefunds(tx, occ, incidentId, now)) ?? "credit";
}

/**
 * The rows a void writes, with any cash stamped on `tx`; null keeps the session
 * for a human. A credit plan still waiting for its end returns the credit
 * there, so its session is voided and the worker closes its remedy.
 */
async function rowsForVoid(
  tx: Tx,
  occ: RetroOccurrence,
  incidentId: string,
  now: Date,
  answered: AnsweredSeats,
): Promise<Prisma.IncidentRemedyCreateManyInput[] | null> {
  const rows: Prisma.IncidentRemedyCreateManyInput[] = [];
  if (answered !== "every-seat") {
    const held = await rowsForHeldSeats(tx, occ, incidentId, now);
    if (held === null) return null;
    rows.push(
      ...held.filter((r) => !r.paymentId || !answered.has(r.paymentId)),
    );
  }
  if (!occ.appointment.classId) return rows;
  return [...rows, ...(await releasedSeatRows(tx, occ, incidentId, now))];
}

/** The payments whose live seats an earlier void already answered for; a seat released before it is never one of them. */
type AnsweredSeats = "every-seat" | ReadonlySet<string>;

/**
 * Each payment of a class or webinar is judged alone, so one seat's refund answers for that seat only; the one
 * payer of any other booking is answered for by any refund that names the session.
 */
async function answeredSeats(
  tx: Tx,
  occ: RetroOccurrence,
): Promise<AnsweredSeats> {
  if (occ.completionStatus !== "VOIDED") return new Set();
  if (occ.seatsSettledAt) return "every-seat";
  const { classId, webinarId } = occ.appointment;
  // A part of the session's price a person returned leaves the rest of the session owed.
  if (classId) {
    return paymentsRefundedForSession(tx, occ.id, refundSettlesPaise);
  }
  // A webinar seat is refunded its remaining balance, so what it already got back counts there.
  if (webinarId) return new Set();
  return (await voidRefundExists(tx, occ.id)) ? "every-seat" : new Set();
}

/** What the incident owes each class seat released since it had the session, stamped on `tx`: its remedy rows. */
async function releasedSeatRows(
  tx: Tx,
  occ: RetroOccurrence,
  incidentId: string,
  now: Date,
): Promise<Prisma.IncidentRemedyCreateManyInput[]> {
  const owed = await releasedSeatsOwed(tx, occ);
  const [blocked] = await stampReleasedSeats(tx, owed, {
    key: ({ userId }) => incidentRefundKey(incidentId, occ.id, userId),
    reason: `platform incident ${incidentId}: one session the seat had before it was released, refunded at its share of the price`,
  });
  if (blocked) {
    throw new OtherRefundOwedError(blocked.paymentId, incidentId, occ.id);
  }
  return owed.map(({ paymentId, userId }) => ({
    incidentId,
    occurrenceId: occ.id,
    userId,
    paymentId,
    kind: "REFUND_NOW" as const,
    dueAt: now,
  }));
}

async function rowsForHeldSeats(
  tx: Tx,
  occ: RetroOccurrence,
  incidentId: string,
  now: Date,
): Promise<Prisma.IncidentRemedyCreateManyInput[] | null> {
  const alreadyVoided = !VOIDABLE_FROM.has(occ.completionStatus);
  const plan = occ.appointment.mentorship;
  if (!settledParent(occ, now)) return remedyRowsFor(occ, incidentId, now);
  // A cancelled class has no make-up to give: every seat is priced from its release (`releasedSeatRows`).
  if (!plan) return [];
  if (alreadyVoided && (await closePricedVoid(tx, occ))) {
    return (await lateOutageRows(tx, occ, incidentId, now)) ?? [];
  }
  const rows = await stampSettledPlanRefunds(tx, occ, incidentId, now);
  if (rows === null && plan.status === "APPROVED") {
    return remedyRowsFor(occ, incidentId, now);
  }
  return rows;
}

/**
 * Voids one overlapping session as PLATFORM_OUTAGE (CAS on the status read)
 * and writes its remedy rows in the same commit, so a kill leaves either both or neither.
 * The scan's row only finds the session: under the booking's lock the session and its parent
 * are read again, and the remedy follows that read. A busy lock, or pay still on its way to the bank whose bearer this
 * changes, leaves it for the next run.
 */
export async function voidForIncident(
  scanned: RetroOccurrence,
  incidentId: string,
  now: Date,
): Promise<{ outcome: RetroOutcome; created: number }> {
  try {
    return await withAppointmentLock(
      scanned.appointmentId,
      () => commitIncidentVoid(scanned, incidentId, now),
      SWEEP_LOCK_RETRY_CONFIG,
    );
  } catch (error) {
    if (
      error instanceof IncidentVoidLost ||
      error instanceof AppointmentBusyError ||
      error instanceof BookingLockUnavailableError ||
      error instanceof SessionPayInFlightError
    ) {
      return { outcome: "lost", created: 0 };
    }
    throw error;
  }
}

/** The void, its refund markers and its remedy rows in one transaction; a lost compare-and-set throws {@link IncidentVoidLost}. */
async function commitIncidentVoid(
  scanned: RetroOccurrence,
  incidentId: string,
  now: Date,
): Promise<{ outcome: RetroOutcome; created: number }> {
  // The seats' email of a class void is rendered before the transaction; a void the scan did not foresee renders inside it.
  const seatEmail =
    scanned.appointment.classId &&
    !settledParent(scanned, now) &&
    VOIDABLE_FROM.has(scanned.completionStatus)
      ? await prepareClassVoidEmail(scanned.appointmentId, scanned.id, now)
      : null;
  const committed = await prisma.$transaction(
    async (tx) => {
      // Booking lock (held by the caller), then the plan's or class's tranche lock, then its payments, then rows.
      if (scanned.appointment.mentorshipId || scanned.appointment.classId) {
        await lockPlanTranches(tx, scanned.appointmentId);
      }
      await lockBookingPayments(tx, scanned.appointmentId);
      const occ = await tx.appointmentOccurrence.findFirst({
        where: { id: scanned.id, isTentative: false, deletedAt: null },
        select: RETRO_SELECT,
      });
      const skipped = {
        outcome: "skipped" as const,
        classVoid: null,
        created: 0,
      };
      if (!occ) return skipped;
      const answered = await answeredSeats(tx, occ);
      if (answered === "every-seat" && !occ.appointment.classId) {
        // Its refund is done, but who bears it is not: the platform's miss from here on.
        if (occ.outcome === "PLATFORM_OUTAGE") return skipped;
        await blamePlatform(tx, occ, now);
        return { ...skipped, outcome: "relabelled" as const };
      }
      let outcome: RetroOutcome = "kept";
      let classVoid: ClassVoid = null;
      const rows = await rowsForVoid(
        tx,
        { ...occ, lostToPlatformAt: now },
        incidentId,
        now,
        answered,
      );
      if (rows === null) {
        await recordSystemEvent({
          db: tx,
          strict: true,
          category: "BOOKING",
          severity: "WARN",
          message: `Incident ${incidentId} kept session ${occ.id}: its plan was settled and a credit seat cannot be repaid in part`,
          context: { incidentId, occurrenceId: occ.id },
          correlationId: `incident-kept:${incidentId}:${occ.id}`,
        });
        return { outcome: "kept" as const, classVoid, created: 0 };
      }
      if (VOIDABLE_FROM.has(occ.completionStatus)) {
        const moved = await transitionOccurrenceCompletion(tx, {
          where: {
            id: occ.id,
            isTentative: false,
            deletedAt: null,
            ...(occ.completionStatus === "SCHEDULED" && { voidedAt: null }),
          },
          to: OccurrenceCompletionStatus.VOIDED,
          fromIn: [occ.completionStatus],
          data: {
            outcome: "PLATFORM_OUTAGE",
            outcomeAt: now,
            // The replaced verdict's confirmation does not carry over to the platform's miss.
            outcomeConfirmedAt: null,
            voidedAt: now,
            completedAt: null,
          },
          reason: `incident:${incidentId}`,
          organizationId: occ.appointment.organizationId,
          appointmentId: occ.appointmentId,
          allowZero: true,
        });
        if (moved === 0) throw new IncidentVoidLost();
        outcome = "voided";
        // A cancelled series has no make-up to schedule; its cash remedy is stamped above.
        if (occ.appointment.classId && !settledParent(occ, now)) {
          classVoid = await onClassSessionVoided(tx, {
            appointmentId: occ.appointmentId,
            occurrenceId: occ.id,
            startsAt: occ.startsAt,
            voidedAt: now,
            hostAttributed: false,
            seatEmail,
          });
        }
        // A plan's delivered session just left its cycle undelivered.
        if (occ.appointment.mentorshipId && isCompletedOccurrence(occ)) {
          await redateTranchesAfterVoid(tx, {
            appointmentId: occ.appointmentId,
            now,
          });
        }
        if (occ.appointment.classId && isCompletedOccurrence(occ)) {
          await dateClassSeatPay(tx, {
            appointmentId: occ.appointmentId,
            now,
          });
        }
      } else if (occ.outcome !== "PLATFORM_OUTAGE") {
        // A void blamed on the host before the declaration is the platform's miss after it.
        await blamePlatform(tx, occ, now);
        outcome = "relabelled";
      }
      const plan = occ.appointment.mentorship;
      if (plan && !LIVE_MENTORSHIP_STATUSES.includes(plan.status)) {
        await settleCloseWithoutRefund(tx, occ.appointmentId, occ.id);
      }
      const created = await createRemedies(tx, rows);
      return { outcome, classVoid, created };
    },
    { timeout: 15_000 },
  );
  await flushClassVoidNotices(committed.classVoid);
  return { outcome: committed.outcome, created: committed.created };
}

/** Rules a session already void as the platform's miss, and its pay follows; the caller holds the booking's payments. */
async function blamePlatform(
  tx: Tx,
  occ: RetroOccurrence,
  now: Date,
): Promise<void> {
  const { count } = await tx.appointmentOccurrence.updateMany({
    where: {
      id: occ.id,
      completionStatus: "VOIDED",
      outcome: occ.outcome,
    },
    data: {
      outcome: "PLATFORM_OUTAGE",
      outcomeAt: now,
      outcomeConfirmedAt: null,
    },
  });
  if (count === 0) throw new IncidentVoidLost();
  if (occ.appointment.classId) {
    await settleCancelledClassMissTx(tx, occ.id);
    await withdrawReliabilityFlag(tx, occ.appointmentId, now);
  }
  await followSessionRuling(tx, occ.appointmentId, now);
}

async function createRemedies(
  tx: Pick<Tx, "incidentRemedy">,
  rows: Prisma.IncidentRemedyCreateManyInput[],
): Promise<number> {
  if (rows.length === 0) return 0;
  const { count } = await tx.incidentRemedy.createMany({
    data: rows,
    skipDuplicates: true,
  });
  return count;
}

interface EnumerateTally {
  voided: number;
  remediesCreated: number;
  failed: (occurrenceId: string, error: unknown) => void;
}

/**
 * Walks the incident's overlapping sessions by id; true when every one is
 * decided, so the incident's enumeration is complete and its notices may go.
 */
export async function enumerateIncident(
  incident: IncidentRow,
  opts: { limit: number; pastDeadline: () => boolean; now: Date },
  tally: EnumerateTally,
): Promise<boolean> {
  let cursor: string | null = null;
  let complete = true;
  for (;;) {
    if (opts.pastDeadline()) return false;
    const page: RetroOccurrence[] = await prisma.appointmentOccurrence.findMany(
      {
        where: {
          ...settlesInIncident(incident),
          ...(cursor ? { id: { gt: cursor } } : {}),
        },
        orderBy: { id: "asc" },
        take: opts.limit,
        select: RETRO_SELECT,
      },
    );
    const bite = await enumeratePage(page, incident.id, opts, tally);
    if (bite === "deadline") return false;
    if (bite === "pending") complete = false;
    cursor = page.at(-1)?.id ?? cursor;
    if (page.length < opts.limit) return complete;
  }
}

/** How long after an incident ends its claimed no-shows are still looked for: the review period of the ops list. */
export const CLAIM_REVIEW_DAYS = 30;

/** Consultation sessions a confirmed no-show claim cancelled inside the incident; `incidentsWithUnreportedClaims` is its SQL twin. */
const claimedInside = (incident: IncidentRow) =>
  ({
    startsAt: { lt: incident.endsAt },
    endsAt: { gt: incident.startsAt },
    isTentative: false,
    deletedAt: { not: null },
    completionStatus: "CANCELLED",
    outcome: "HOST_ABSENT",
    outcomeConfirmedAt: { not: null },
    appointment: { consultationId: { not: null } },
  }) satisfies Prisma.AppointmentOccurrenceWhereInput;

/** The sessions of this incident already reported, read from their ops items. */
async function reportedClaims(
  db: Pick<Tx, "systemEvent">,
  incidentId: string,
): Promise<string[]> {
  const prefix = `${INCIDENT_NO_SHOW_CLAIM_PREFIX}${incidentId}:`;
  const rows = await db.systemEvent.findMany({
    where: { correlationId: { startsWith: prefix } },
    select: { correlationId: true },
  });
  return rows.flatMap((r) =>
    r.correlationId ? [r.correlationId.slice(prefix.length)] : [],
  );
}

/** The claims of this incident not reported yet, at most `take`, so a reported page never hides the rest. */
async function unreportedClaims(
  db: Pick<Tx, "systemEvent" | "appointmentOccurrence">,
  incident: IncidentRow,
  take: number,
) {
  const reported = await reportedClaims(db, incident.id);
  return db.appointmentOccurrence.findMany({
    where: {
      ...claimedInside(incident),
      ...(reported.length > 0 ? { id: { notIn: reported } } : {}),
    },
    select: {
      id: true,
      appointmentId: true,
      appointment: {
        select: {
          payments: {
            where: { paymentStatus: "SUCCEEDED", deletedAt: null },
            select: { id: true },
            orderBy: { createdAt: "asc" },
            take: 1,
          },
        },
      },
    },
    orderBy: { id: "asc" },
    take,
  });
}

/**
 * Incidents ended inside the review period that still hold a claimed no-show
 * with no ops item, newest end first, so an older one is reached once the newer
 * are reported. The SQL twin of `claimedInside`; change both together.
 */
export function incidentsWithUnreportedClaims(
  db: Pick<Tx, "$queryRaw">,
  now: Date,
  take: number,
  incidentId: string | null = null,
): Promise<IncidentRow[]> {
  const since = new Date(now.getTime() - CLAIM_REVIEW_DAYS * 86_400_000);
  const only = incidentId ? Prisma.sql`AND i.id = ${incidentId}` : Prisma.empty;
  return db.$queryRaw<IncidentRow[]>`
    SELECT i.id, i."startsAt", i."endsAt"
    FROM "PlatformIncident" i
    WHERE i."endsAt" > ${since} ${only}
      AND EXISTS (
        SELECT 1
        FROM "AppointmentOccurrence" o
        JOIN "Appointment" a ON a.id = o."appointmentId"
        WHERE o."startsAt" < i."endsAt"
          AND o."endsAt" > i."startsAt"
          AND o."isTentative" = false
          AND o."deletedAt" IS NOT NULL
          AND o."completionStatus" = 'CANCELLED'
          AND o.outcome = 'HOST_ABSENT'
          AND o."outcomeConfirmedAt" IS NOT NULL
          AND a."consultationId" IS NOT NULL
          AND NOT EXISTS (
            SELECT 1 FROM "SystemEvent" e
            WHERE e."correlationId" = ${INCIDENT_NO_SHOW_CLAIM_PREFIX} || i.id || ':' || o.id
          )
      )
    ORDER BY i."endsAt" DESC, i.id
    LIMIT ${take}`;
}

/** Whether any recent incident has a claimed no-show nobody reported: the ticker's idle probe, one statement. */
export async function hasUnreportedClaims(
  db: Pick<Tx, "$queryRaw">,
  now: Date,
  outOfTime: () => boolean,
): Promise<boolean> {
  if (outOfTime()) return true;
  return (await incidentsWithUnreportedClaims(db, now, 1)).length > 0;
}

/**
 * The incident's own record of a no-show claim that won the race against it.
 * Re-run on every pass while the incident is recent, so a claim committed after
 * one pass's read is reported by the next; one ops item per session. The pay the claim took goes by the incident when it
 * covers every session the claim cancelled; pay still on its way to the bank leaves the session for the next pass.
 */
export async function reportClaimedNoShows(
  incident: IncidentRow,
): Promise<string[]> {
  const claimed = await unreportedClaims(prisma, incident, 200);
  const reported: string[] = [];
  for (const occ of claimed) {
    const correlationId = `${INCIDENT_NO_SHOW_CLAIM_PREFIX}${incident.id}:${occ.id}`;
    const seen = await prisma.systemEvent.findFirst({
      where: { correlationId },
      select: { id: true },
    });
    if (seen) continue;
    try {
      await prisma.$transaction(async (tx) => {
        await blamePlatformForClaim(tx, occ.appointmentId, incident);
        await recordSystemEvent({
          db: tx,
          strict: true,
          category: "BOOKING",
          severity: "WARN",
          message: `An expert no-show was claimed inside incident ${incident.id}; check its refund, the strike and the expert's earnings`,
          context: {
            incidentId: incident.id,
            occurrenceId: occ.id,
            appointmentId: occ.appointmentId,
            paymentId: occ.appointment.payments[0]?.id ?? null,
          },
          correlationId,
        });
      });
    } catch (error) {
      if (error instanceof SessionPayInFlightError) continue;
      throw error;
    }
    reported.push(occ.id);
  }
  return reported;
}

/** Rules the sessions a no-show claim cancelled with their consultation as the platform's miss, when the incident overlaps them all. */
async function blamePlatformForClaim(
  tx: Tx,
  appointmentId: string,
  incident: IncidentRow,
): Promise<void> {
  await lockBookingPayments(tx, appointmentId);
  const claimed = await tx.appointmentOccurrence.findMany({
    where: { appointmentId, ...CLAIMED_SESSION },
    select: { id: true, startsAt: true, endsAt: true },
  });
  const covered = claimed.every(
    (o) => o.startsAt < incident.endsAt && o.endsAt > incident.startsAt,
  );
  if (!covered) return;
  const now = new Date();
  await tx.appointmentOccurrence.updateMany({
    where: {
      id: { in: claimed.map((o) => o.id) },
      completionStatus: "CANCELLED",
      outcome: "HOST_ABSENT",
    },
    data: { outcome: "PLATFORM_OUTAGE", outcomeAt: now },
  });
  await followSessionRuling(tx, appointmentId, now);
}

/** One page of the walk: "deadline" stops the run, "pending" leaves work for a later one. */
async function enumeratePage(
  page: RetroOccurrence[],
  incidentId: string,
  opts: { pastDeadline: () => boolean; now: Date },
  tally: EnumerateTally,
): Promise<"done" | "pending" | "deadline"> {
  const bufferCutoff = new Date(opts.now.getTime() - RETRO_BUFFER_MS);
  let result: "done" | "pending" = "done";
  for (const occ of page) {
    if (opts.pastDeadline()) return "deadline";
    if (occ.completionStatus === "SCHEDULED" && occ.endsAt > bufferCutoff) {
      // Still inside the live-overrun buffer; a later run voids it.
      result = "pending";
      continue;
    }
    try {
      const { outcome, created } = await voidForIncident(
        occ,
        incidentId,
        opts.now,
      );
      if (outcome === "voided") tally.voided += 1;
      if (outcome === "lost") result = "pending";
      tally.remediesCreated += created;
    } catch (error) {
      result = "pending";
      tally.failed(occ.id, error);
      await reportSeatSessionsUnknownFrom(error);
    }
  }
  return result;
}

/**
 * Moves the plan's end 7 days later, relative to the end it reads: a CAS on
 * that end, re-read when another extension or a session return wins the race.
 * False when the plan can no longer be extended.
 */
export async function extendPlanForIncident(
  tx: Pick<Tx, "mentorship">,
  mentorshipId: string,
  now: Date,
): Promise<boolean> {
  for (let attempt = 0; attempt < EXTENSION_CAS_ATTEMPTS; attempt++) {
    const sub = await tx.mentorship.findUnique({
      where: { id: mentorshipId },
      select: EXTENDABLE_SELECT,
    });
    if (!sub || !planIsExtendable(sub, now)) return false;
    const planEnd = new Date(
      mentorshipPlanEnd(sub).getTime() + INCIDENT_PLAN_EXTENSION_MS,
    );
    const { count } = await tx.mentorship.updateMany({
      where: {
        id: mentorshipId,
        status: sub.status,
        planEndsAt: sub.planEndsAt,
      },
      data: { planEndsAt: planEnd },
    });
    if (count === 1) {
      await moveRenewalToPlanEnd(tx, { mentorshipId, planEnd, now });
      return true;
    }
  }
  // Rolls the remedy's done stamp back with it; the next run re-applies.
  throw new Error(`Mentorship ${mentorshipId} moved under the extension`);
}
