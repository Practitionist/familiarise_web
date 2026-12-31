/**
 * #1780 row 4 — the host cancels ONE session of a class series.
 *
 * The session is made up within 14 days (a new occurrence with the same
 * ordinal, held by the day-14 deadline) or every seat that held it is
 * refunded one unit by the settle sweep. A cancelled session keeps no
 * `deletedAt`, so it stays countable: every host cancellation is a miss, made
 * up or not, and 3 host misses inside 30 days (or max(3, 15 % of N) misses in
 * all) give the learners the right to leave with every undelivered session refunded.
 */

import { seatJoinedAt } from "@/lib/booking/seat-session";
import {
  OccurrenceCompletionStatus,
  Prisma,
  type OccurrenceOutcome,
} from "@prisma/client";
import type { RequiredNoticeKind } from "@/lib/notifications/required-notices";

import prisma, { type Tx } from "@/lib/prisma";
import { transitionOccurrenceCompletion } from "@/lib/booking/transitions";
import {
  recordSystemError,
  recordSystemEvent,
} from "@/lib/enterprise/system-events";
import { recomputeEarningsHold } from "@/lib/payments/payouts/earnings-hold";
import { NOVU_WORKFLOWS } from "@/lib/novu/workflows";
import { stageBell } from "@/lib/novu/stage-bell";
import {
  flushNotificationsAfter,
  type StagedEmailBundleEntry,
} from "@/lib/novu/stage-then-attempt";
import {
  DEFAULT_NOTIFICATION_TIMEZONE,
  formatNotificationDateTime,
  groupRecipientsByTimezone,
  resolveRecipientTimezones,
} from "@/lib/novu/humanize";
import type { NovuPayload, StagedTrigger } from "@/lib/novu/outbox";
import type { NovuWorkflowId } from "@/lib/novu/templates/types";
import {
  prepareAppointmentCancelledEmail,
  prepareClassSessionEmails,
  stageAppointmentCancelledEmailOrAbort,
  stageClassSessionEmails,
  stageAppointmentRescheduledEmail,
  stageClassExitAvailableEmails,
  type AppointmentCancelledEmailArgs,
  type AppointmentRescheduledEmailArgs,
  type ClassSessionLifecycleEmailArgs,
} from "@/lib/email/senders/booking";
import type { PreparedSpecEmails } from "@/lib/email/senders/shared";
import { goHref } from "@/lib/dashboard/go";
import {
  withAppointmentLock,
  withEventCheckoutLock,
} from "@/utils/appointmentlock";
import { SCHEDULING_INTERVAL_MS } from "@/lib/appointments/occurrences";
import { ScheduleValidationService } from "@/utils/scheduling-engine/ScheduleValidationService";
import { seatHoldingParticipant } from "@/utils/scheduling-engine/occupancyPolicy";
import {
  acceptedCohostProfileIds,
  hostBatchEntries,
  lockHostBatchInTx,
  lockPlanForMove,
  withHostSlotBatch,
} from "./host-slot-batch";
import { collaboratorUserIds } from "@/lib/collaborators/recipients";
import { notificationHref } from "@/lib/novu/resolve-href";
import { OpsRefusal } from "@/lib/backoffice/ops-refusal-error";
import { isExclusionViolation } from "@/lib/db/pg-errors";
import {
  assertCollaboratorsAvailableForWindows,
  cohostHoursSentence,
  CollaboratorUnavailableError,
  findWindowOutsideCohostHours,
  findWindowOutsideHours,
  publishedHoursSentence,
} from "@/lib/collaborators/availability";
import { BookingRuleError } from "./booking-rule-error";
import {
  attendeeClashes,
  extendRetimeLeave,
  RETIME_TX_OPTIONS,
  retimeLeaveUntil,
  splitByClash,
} from "./retime-leave";
import {
  isNegativeMoneyOutcome,
  makeUpStartDeadline,
  makeUpStartsByDeadline,
  makeUpWindowStart,
  MAKEUP_WINDOW_DAYS,
  MISS_WHERE,
} from "./misses";
import {
  formatForViewer,
  UTC_ZONE,
  type ViewerZone,
} from "@/lib/time/viewer-zone";
import { eventTimeRefusal } from "./event-time-rules";
import {
  isOperatorFlag,
  isReliabilityClear,
  isWithdrawnFlag,
} from "./reliability-flag";
import { pendingVoidRefusal, seatCarriesMoney } from "./pending-void-gate";
import {
  reliabilityThresholdMet,
  seatLedger,
  seriesLedger,
  seriesLedgerAfterMiss,
  storedSessionsSold,
  type SeriesLedger,
} from "./class-series";
import {
  occurrenceRefundKey,
  readSeatOrder,
  refundSeatSession,
  SEATED,
} from "./seat-session-refund";
import { queueCreditSessionTx } from "./credit-session-item";
import { reportSeatSessionsUnknown } from "./seat-sessions-unknown";
import {
  readSessionShare,
  sessionNumberRefunded,
} from "./session-number-refunds";
import { liveLearnerSeat } from "./participants";
import { assertClassDailyCap } from "./class-daily-cap";

// Lives with the miss predicates so light readers (Home, #1527) skip this module.
export { MAKEUP_WINDOW_DAYS };
const DAY_MS = 86_400_000;
const UTC_VIEWER: ViewerZone = { zone: UTC_ZONE, own: false };

export { occurrenceRefundKey };

const isMiss = (o: {
  completionStatus: OccurrenceCompletionStatus;
  hostCancelledAt: Date | null;
  voidedAt: Date | null;
}) =>
  (o.completionStatus === OccurrenceCompletionStatus.CANCELLED &&
    !!o.hostCancelledAt) ||
  (o.completionStatus === OccurrenceCompletionStatus.VOIDED && !!o.voidedAt);

/**
 * One rendered instant can only be correct for one zone, and seat holders
 * span them (#536): stage one bell per distinct recipient zone (usually
 * one) instead of stamping every copy in UTC. Re-runs upsert the same rows
 * — the transaction id covers the recipients — so the dedupe key stays
 * zone-free.
 */
export async function stageBellsByZone(
  tx: Tx,
  workflowId: NovuWorkflowId,
  userIds: string[],
  payload: (zone: string) => NovuPayload,
  dedupeKey: string,
  required?: RequiredNoticeKind,
): Promise<StagedTrigger[]> {
  const zones = await resolveRecipientTimezones(userIds, tx);
  const bells: StagedTrigger[] = [];
  for (const [zone, ids] of groupRecipientsByTimezone(userIds, zones)) {
    const bell = await stageBell(tx, {
      workflowId,
      recipients: ids,
      payload: payload(zone),
      dedupeKey,
      ...(required ? { required } : {}),
    });
    if (bell) bells.push(bell);
  }
  return bells;
}

/** House format in the recipient's zone (`Sat, 6 Sep 2026 · 7:53 AM IST`). */
export const zoned = (d: Date, zone: string): string =>
  formatNotificationDateTime(d, zone) ??
  formatNotificationDateTime(d, DEFAULT_NOTIFICATION_TIMEZONE) ??
  d.toISOString();

/** The plan's team as bell recipients, minus the actor and anyone already told as a seat holder. */
async function teamToTell(
  tx: Tx,
  classPlanId: string,
  alreadyTold: readonly (string | null)[],
): Promise<string[]> {
  const skip = new Set(alreadyTold);
  const team = await collaboratorUserIds("class", classPlanId, tx);
  return team.filter((userId) => !skip.has(userId));
}

export interface ClassActor {
  userId: string;
  expertProfileId: string | null;
}

/** A class session change's bells and emails, staged in its transaction and attempted after its commit. */
export interface ClassSessionNotices {
  bells: StagedTrigger[];
  emails: StagedEmailBundleEntry[];
}

const noNotices = (): ClassSessionNotices => ({ bells: [], emails: [] });

const HOSTED_CLASS_SELECT = {
  id: true,
  organizationId: true,
  class: {
    select: {
      id: true,
      status: true,
      classPlan: {
        select: {
          id: true,
          title: true,
          expertProfileId: true,
          expertProfile: {
            select: { user: { select: { id: true, name: true } } },
          },
        },
      },
    },
  },
} satisfies Prisma.AppointmentSelect;

/** The class behind an appointment; who may act on it is the caller's door. */
export async function readHostedClass(appointmentId: string) {
  const appointment = await prisma.appointment.findUnique({
    where: { id: appointmentId },
    select: HOSTED_CLASS_SELECT,
  });
  const cls = appointment?.class;
  if (!appointment || !cls) return { found: false as const };
  return { found: true as const, appointment, cls };
}

export type HostedClass = Extract<
  Awaited<ReturnType<typeof readHostedClass>>,
  { found: true }
>;

/**
 * Whether the reliability flag is due, from the class's flag events, newest first. An active flag is never repeated, an
 * operator's clear stands until a host miss after it, and the flag's own withdrawal stands in the way of none. The
 * caller has already checked the miss threshold.
 */
export function reliabilityFlagDue(
  events: readonly { createdAt: Date; context: unknown }[],
  lastMissAt: Date,
): boolean {
  const [latest] = events;
  if (latest && !isReliabilityClear(latest.context)) return false;
  const cleared = events.find(
    (e) => isReliabilityClear(e.context) && !isWithdrawnFlag(e.context),
  );
  return !cleared || lastMissAt > cleared.createdAt;
}

/**
 * A confirmed void of the class stopped being the host's, in the caller's transaction: the flag raised for it is
 * withdrawn when the host misses left no longer meet the threshold. The exit right is read from the sessions themselves.
 */
export async function withdrawReliabilityFlag(
  tx: Tx,
  appointmentId: string,
  now: Date,
): Promise<void> {
  const appointment = await tx.appointment.findUnique({
    where: { id: appointmentId },
    select: { organizationId: true, class: { select: { id: true } } },
  });
  if (!appointment?.class) return;
  const correlationId = `class-reliability:${appointment.class.id}`;
  const latest = await tx.systemEvent.findFirst({
    where: { correlationId },
    orderBy: { createdAt: "desc" },
    select: { context: true },
  });
  if (
    !latest ||
    isReliabilityClear(latest.context) ||
    isOperatorFlag(latest.context) ||
    reliabilityThresholdMet(await seriesLedger(tx, appointmentId, now))
  ) {
    return;
  }
  await recordSystemEvent({
    db: tx,
    strict: true,
    organizationId: appointment.organizationId,
    category: "BOOKING",
    severity: "INFO",
    message: `Class ${appointment.class.id} reliability flag withdrawn: a session it counted is no longer the host's miss`,
    context: { cleared: true, withdrawn: true },
    correlationId,
  });
}

/**
 * The reliability flag when due, and the exit-right bells when the right first
 * trips. Every miss counts toward the exit right's total; only host-attributed
 * ones (a cancel, CUT_SHORT, HOST_ABSENT) count in its 30-day window and raise the flag.
 */
async function onExitRightTripped(
  tx: Tx,
  hosted: HostedClass,
  ledger: SeriesLedger,
  seatUserIds: string[],
  opts: { missedAt: Date; hostAttributed: boolean; firstTrip: boolean },
): Promise<ClassSessionNotices> {
  const correlationId = `class-reliability:${hosted.cls.id}`;
  if (opts.hostAttributed && reliabilityThresholdMet(ledger)) {
    const events = await tx.systemEvent.findMany({
      where: { correlationId },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      select: { createdAt: true, context: true },
    });
    if (reliabilityFlagDue(events, opts.missedAt)) {
      await recordSystemError({
        organizationId: hosted.appointment.organizationId,
        category: "BOOKING",
        summary: `Class ${hosted.cls.id} reached the learner exit right`,
        err: new Error("CLASS_RELIABILITY"),
        context: {
          expertProfileId: hosted.cls.classPlan.expertProfileId,
          misses: ledger.hostMisses,
          N: ledger.N,
        },
        correlationId,
        db: tx,
      });
    }
  }
  if (!opts.firstTrip) return noNotices();
  const misses = ledger.misses;
  const dashboardUrl = goHref("client", "appointments");
  const bells: StagedTrigger[] = [];
  for (const userId of seatUserIds) {
    const bell = await stageBell(tx, {
      workflowId: NOVU_WORKFLOWS.CLASS_EXIT_AVAILABLE,
      recipients: [userId],
      payload: {
        planTitle: hosted.cls.classPlan.title,
        misses,
        // every seat holder here is a learner.
        dashboardUrl,
      },
      dedupeKey: `exit-avail:${hosted.cls.id}:${userId}`,
    });
    if (bell) bells.push(bell);
  }
  // Owed only once this miss has landed, so it renders here, on the first trip alone.
  const rows =
    seatUserIds.length > 0
      ? await stageClassExitAvailableEmails(tx, {
          appointmentId: hosted.appointment.id,
          userIds: seatUserIds,
          planTitle: hosted.cls.classPlan.title,
          missedCount: misses,
          dashboardUrl,
        })
      : [];
  return {
    bells,
    emails: [{ rows, emailType: "CLASS_SESSION_EXIT_AVAILABLE" }],
  };
}

/** E-2 — cancel one future session; no deletedAt, so it stays a miss. */
/** The history reason of a host's one-session cancel; the refund sweep reads its actor. */
export const HOST_CANCELLED_SESSION_REASON = "HOST_CANCELLED_SESSION";

const UNSOLD_CLASS_HAS_NO_SESSION_CANCEL =
  "This class has no learners yet, so one session can't be cancelled on its own. Use Set times to change the class instead.";

export async function cancelClassSession(
  hosted: HostedClass,
  occurrenceId: string,
  actorUserId: string | null,
  /** Asked under the class's lock before anything is written; its refusal changes nothing. */
  assertInTx?: (tx: Tx) => Promise<void>,
) {
  const appointmentId = hosted.appointment.id;
  const hostName = hostNameOf(hosted.cls);
  const seatEmail = await prepareSeatCancelEmail({
    appointmentId,
    occurrenceId,
    hostName,
    actorUserId,
  });
  const result = await withAppointmentLock(appointmentId, () =>
    prisma.$transaction(async (tx) => {
      const now = new Date();
      // A session is owed to a seat: with no live learner seat the class is re-planned, as the allocator allows.
      const liveSeats = await tx.appointmentParticipant.count({
        where: { appointmentId, ...liveLearnerSeat() },
      });
      if (liveSeats === 0) {
        throw new BookingRuleError(
          "USE_TIMINGS",
          UNSOLD_CLASS_HAS_NO_SESSION_CANCEL,
        );
      }
      await assertInTx?.(tx);
      const moved = await transitionOccurrenceCompletion(tx, {
        where: {
          id: occurrenceId,
          appointmentId,
          startsAt: { gt: now },
          isTentative: false,
        },
        to: OccurrenceCompletionStatus.CANCELLED,
        fromIn: [OccurrenceCompletionStatus.SCHEDULED],
        data: { hostCancelledAt: now },
        reason: HOST_CANCELLED_SESSION_REASON,
        // The delayed refund notice reads who cancelled from this history row.
        actorUserId,
        allowZero: true,
      });
      if (moved === 0) {
        throw new BookingRuleError(
          "SESSION_NOT_CANCELLABLE",
          "This session can no longer be cancelled — it has started, finished or was already cancelled.",
        );
      }
      const session = await tx.appointmentOccurrence.findUniqueOrThrow({
        where: { id: occurrenceId },
        select: { startsAt: true },
      });
      const makeUpBy = new Date(now.getTime() + MAKEUP_WINDOW_DAYS * DAY_MS);
      const seats = await tx.appointmentParticipant.findMany({
        where: { appointmentId, ...SEATED },
        select: { userId: true },
      });
      const seatUserIds = seats.map((s) => s.userId);
      const dashboardUrl = goHref("client", "appointments");
      const { bells, emails } = noNotices();
      const cancelBell = (url: string) => (zone: string) => ({
        planTitle: hosted.cls.classPlan.title,
        expertName: hostName,
        dateTime: zoned(session.startsAt, zone),
        makeUpBy: zoned(makeUpBy, zone),
        dashboardUrl: url,
      });
      // The plan's team hears of the cancelled session; their switches apply.
      const team = await teamToTell(tx, hosted.cls.classPlan.id, [
        actorUserId,
        ...seatUserIds,
      ]);
      if (team.length > 0) {
        bells.push(
          ...(await stageBellsByZone(
            tx,
            NOVU_WORKFLOWS.CLASS_SESSION_CANCELLED,
            team,
            (zone) => ({
              ...cancelBell(
                notificationHref(
                  hosted.appointment.organizationId,
                  "appointments",
                ),
              )(zone),
              forTeam: true,
            }),
            `occ-cancel:${occurrenceId}:team`,
          )),
        );
      }
      if (seatUserIds.length > 0) {
        // Every seat holder here is a learner.
        const cancelPayload = cancelBell(dashboardUrl);
        // A seat holder who cancelled the session themself keeps their own switches.
        const others = seatUserIds.filter((id) => id !== actorUserId);
        const own = seatUserIds.filter((id) => id === actorUserId);
        bells.push(
          ...(await stageBellsByZone(
            tx,
            NOVU_WORKFLOWS.CLASS_SESSION_CANCELLED,
            others,
            cancelPayload,
            `occ-cancel:${occurrenceId}`,
            "CANCELLED_BY_HOST",
          )),
          ...(await stageBellsByZone(
            tx,
            NOVU_WORKFLOWS.CLASS_SESSION_CANCELLED,
            own,
            cancelPayload,
            `occ-cancel:${occurrenceId}`,
          )),
        );
        // Commits with the cancel: a failed write or render rolls it back for the host to retry.
        emails.push({
          rows: await stageAppointmentCancelledEmailOrAbort(
            tx,
            seatCancelEmailArgs({
              appointmentId,
              seatUserIds,
              startsAt: session.startsAt,
              hostName,
              requiredFor: others,
            }),
            seatEmail,
          ),
          emailType: "APPOINTMENT_CANCELLED",
        });
      }
      const { ledger, heldBefore } = await seriesLedgerAfterMiss(
        tx,
        appointmentId,
        { occurrenceId },
        now,
      );
      // Past the threshold every miss re-checks the flag (an ops clear may
      // precede it); the learners' bells go out only on the first trip.
      if (ledger.exitRight) {
        const exit = await onExitRightTripped(tx, hosted, ledger, seatUserIds, {
          missedAt: now,
          hostAttributed: true,
          firstTrip: !heldBefore,
        });
        bells.push(...exit.bells);
        emails.push(...exit.emails);
      }
      return {
        occurrenceId,
        hostCancelledAt: now,
        makeUpBy,
        misses: ledger.misses,
        exitRight: ledger.exitRight,
        notices: { bells, emails },
      };
    }),
  );
  await flushNotificationsAfter(result.notices, "class-sessions.cancel");
  return {
    occurrenceId: result.occurrenceId,
    hostCancelledAt: result.hostCancelledAt,
    makeUpBy: result.makeUpBy,
    misses: result.misses,
    exitRight: result.exitRight,
  };
}

function hostNameOf(cls: HostedClass["cls"]): string {
  return cls.classPlan.expertProfile?.user.name ?? "Your host";
}

const byId = (a: string, b: string) => a.localeCompare(b);

/** The make-up deadline a void's notices name: 14 days from its window's start. */
const makeUpDeadline = (windowStart: Date) =>
  new Date(windowStart.getTime() + MAKEUP_WINDOW_DAYS * DAY_MS);

/** The seats' cancellation email for one session; the same inputs give the same args before and inside the transaction. */
function seatCancelEmailArgs(args: {
  appointmentId: string;
  seatUserIds: readonly string[];
  startsAt: Date;
  hostName: string;
  /** The seats the host's cancel makes it a required notice for. */
  requiredFor: readonly string[];
}): AppointmentCancelledEmailArgs {
  const seats = [...args.seatUserIds].sort(byId);
  return {
    appointmentId: args.appointmentId,
    userIds: seats,
    attendeeUserIds: seats,
    requiredFor: [...args.requiredFor].sort(byId),
    onCalendar: true,
    startsAt: args.startsAt,
    cancelledBy: args.hostName,
    dashboardUrl: goHref("client", "appointments"),
  };
}

/** The seats' void email, saying what the bell says: the session did not count, and the make-up deadline. */
function seatVoidEmailArgs(args: {
  appointmentId: string;
  seatUserIds: readonly string[];
  startsAt: Date;
  windowStart: Date;
  planTitle: string;
  hostName: string;
}): ClassSessionLifecycleEmailArgs {
  const seats = [...args.seatUserIds].sort(byId);
  return {
    appointmentId: args.appointmentId,
    userIds: seats,
    attendeeUserIds: seats,
    kind: "CANCELLED",
    voided: true,
    planTitle: args.planTitle,
    expertName: args.hostName,
    startsAt: args.startsAt,
    makeUpBy: makeUpDeadline(args.windowStart),
    dashboardUrl: goHref("client", "appointments"),
  };
}

/** The seats and the session's start, read before the transaction that stages their email; null when there is none to send. */
async function readSeatsBefore(appointmentId: string, occurrenceId: string) {
  const seats = await prisma.appointmentParticipant.findMany({
    where: { appointmentId, ...SEATED },
    select: { userId: true },
  });
  const session = await prisma.appointmentOccurrence.findUnique({
    where: { id: occurrenceId },
    select: { startsAt: true },
  });
  const seatUserIds = seats.map((seat) => seat.userId);
  return session && seatUserIds.length > 0
    ? { seatUserIds, startsAt: session.startsAt }
    : null;
}

/**
 * Renders the seats' cancellation email before the cancel's transaction, from a read of
 * the same rows; null when that failed, and the transaction renders it itself.
 */
async function prepareSeatCancelEmail(args: {
  appointmentId: string;
  occurrenceId: string;
  hostName: string;
  actorUserId: string | null;
}): Promise<PreparedSpecEmails | null> {
  try {
    const before = await readSeatsBefore(args.appointmentId, args.occurrenceId);
    if (!before) return null;
    return await prepareAppointmentCancelledEmail(
      seatCancelEmailArgs({
        appointmentId: args.appointmentId,
        ...before,
        hostName: args.hostName,
        requiredFor: before.seatUserIds.filter((id) => id !== args.actorUserId),
      }),
    );
  } catch {
    return null;
  }
}

/**
 * The seats' email for a void of one class session whose make-up window starts at
 * `windowStart`, rendered before the voiding or confirming transaction; null when that
 * failed, and the transaction renders it itself.
 */
export async function prepareClassVoidEmail(
  appointmentId: string,
  occurrenceId: string,
  windowStart: Date,
): Promise<PreparedSpecEmails | null> {
  try {
    const hosted = await readHostedClass(appointmentId);
    const before = await readSeatsBefore(appointmentId, occurrenceId);
    if (!hosted.found || !before) return null;
    return await prepareClassSessionEmails(
      seatVoidEmailArgs({
        appointmentId,
        ...before,
        windowStart,
        planTitle: hosted.cls.classPlan.title,
        hostName: hostNameOf(hosted.cls),
      }),
    );
  } catch {
    return null;
  }
}

/**
 * The seat holders' notice of a void's make-up window (the cancel bell's voided
 * variant and the class session email), naming 14 days from `windowStart`, staged in `tx`.
 */
async function stageVoidMakeUpNotice(
  tx: Tx,
  args: {
    appointmentId: string;
    occurrenceId: string;
    startsAt: Date;
    windowStart: Date;
    seatUserIds: string[];
    planTitle: string;
    hostName: string;
    seatEmail?: PreparedSpecEmails | null;
  },
): Promise<ClassSessionNotices> {
  if (args.seatUserIds.length === 0) return noNotices();
  const dashboardUrl = goHref("client", "appointments");
  const bells = await stageBellsByZone(
    tx,
    NOVU_WORKFLOWS.CLASS_SESSION_CANCELLED,
    args.seatUserIds,
    (zone) => ({
      voided: true,
      appointmentId: args.appointmentId,
      planTitle: args.planTitle,
      expertName: args.hostName,
      dateTime: zoned(args.startsAt, zone),
      makeUpBy: zoned(makeUpDeadline(args.windowStart), zone),
      // Every seat holder here is a learner.
      dashboardUrl,
    }),
    `occ-void:${args.occurrenceId}`,
  );
  const rows = await stageClassSessionEmails(
    tx,
    seatVoidEmailArgs(args),
    args.seatEmail,
  );
  return { bells, emails: [{ rows, emailType: "CLASS_SESSION_CANCELLED" }] };
}

/** The seat holders a make-up may still come to: a cancelled class holds none, so its seats are promised nothing. */
async function makeUpSeatUserIds(
  tx: Tx,
  appointmentId: string,
  cls: HostedClass["cls"],
): Promise<string[]> {
  if (cls.status === "CANCELLED") return [];
  const seats = await tx.appointmentParticipant.findMany({
    where: { appointmentId, ...SEATED },
    select: { userId: true },
  });
  return seats.map((s) => s.userId);
}

/**
 * #1569 — the outcome sweep voided one class session, inside its transaction:
 * the seats hear their make-up window (the cancel bell's voided variant), and
 * the exit right is re-checked because a void is a miss. A void whose negative
 * verdict is unconfirmed has no make-up window yet: the seats hear it, and the
 * exit right is re-checked, in `onClassVoidConfirmed`.
 */
export async function onClassSessionVoided(
  tx: Tx,
  args: {
    appointmentId: string;
    occurrenceId: string;
    startsAt: Date;
    voidedAt: Date;
    hostAttributed: boolean;
    /** An existing void newly blamed on the host: the miss itself is not new. */
    relabelled?: boolean;
    /** The seats' email rendered before the transaction ({@link prepareClassVoidEmail}). */
    seatEmail?: PreparedSpecEmails | null;
  },
): Promise<ClassSessionNotices> {
  const appointment = await tx.appointment.findUnique({
    where: { id: args.appointmentId },
    select: HOSTED_CLASS_SELECT,
  });
  const cls = appointment?.class;
  if (!appointment || !cls) return noNotices();
  const hosted: HostedClass = {
    found: true,
    appointment,
    cls,
  };
  const seatUserIds = await makeUpSeatUserIds(tx, args.appointmentId, cls);
  const voided = await tx.appointmentOccurrence.findUnique({
    where: { id: args.occurrenceId },
    select: { outcome: true, outcomeConfirmedAt: true, voidedAt: true },
  });
  const awaitsConfirmation =
    isNegativeMoneyOutcome(voided?.outcome ?? null) &&
    !voided?.outcomeConfirmedAt;
  const { bells, emails } = noNotices();
  if (!awaitsConfirmation) {
    const notice = await stageVoidMakeUpNotice(tx, {
      appointmentId: args.appointmentId,
      occurrenceId: args.occurrenceId,
      startsAt: args.startsAt,
      // The row's own window start, which a relabel of an already confirmed void keeps.
      windowStart: (voided && makeUpWindowStart(voided)) ?? args.voidedAt,
      seatUserIds,
      planTitle: cls.classPlan.title,
      hostName: hostNameOf(cls),
      seatEmail: args.seatEmail,
    });
    bells.push(...notice.bells);
    emails.push(...notice.emails);
  }
  // The plan's team hears that the session did not count; their switches apply.
  // A team member who also holds a seat hears the team's sentence while the seats' notice waits.
  const team = await teamToTell(
    tx,
    cls.classPlan.id,
    awaitsConfirmation ? [] : seatUserIds,
  );
  if (team.length > 0) {
    bells.push(
      ...(await stageBellsByZone(
        tx,
        NOVU_WORKFLOWS.CLASS_SESSION_CANCELLED,
        team,
        (zone) => ({
          forTeam: true,
          voided: true,
          planTitle: cls.classPlan.title,
          dateTime: zoned(args.startsAt, zone),
          dashboardUrl: notificationHref(
            appointment.organizationId,
            "appointments",
          ),
        }),
        `occ-void:${args.occurrenceId}:team`,
      )),
    );
  }
  if (!awaitsConfirmation) {
    const exit = await exitRightAfterMiss(tx, hosted, seatUserIds, {
      landed: { occurrenceId: args.occurrenceId, relabelled: args.relabelled },
      missedAt: args.voidedAt,
      hostAttributed: args.hostAttributed,
    });
    bells.push(...exit.bells);
    emails.push(...exit.emails);
  }
  return { bells, emails };
}

/** The series ledger after a miss lands, and the flag and first-trip exit bells it calls for. */
async function exitRightAfterMiss(
  tx: Tx,
  hosted: HostedClass,
  seatUserIds: string[],
  args: {
    landed: { occurrenceId: string; relabelled?: boolean };
    missedAt: Date;
    hostAttributed: boolean;
  },
): Promise<ClassSessionNotices> {
  const { ledger, heldBefore } = await seriesLedgerAfterMiss(
    tx,
    hosted.appointment.id,
    args.landed,
    args.missedAt,
  );
  if (!ledger.exitRight) return noNotices();
  return onExitRightTripped(tx, hosted, ledger, seatUserIds, {
    missedAt: args.missedAt,
    hostAttributed: args.hostAttributed,
    firstTrip: !heldBefore,
  });
}

/**
 * A class void's host-attributed verdict was just confirmed, in the caller's
 * transaction: its make-up window starts now, so the seats hear it with that
 * date, and the miss now counts, so the flag and the exit right are re-checked
 * as `onClassSessionVoided` would have at the void.
 */
export async function onClassVoidConfirmed(
  tx: Tx,
  args: {
    appointmentId: string;
    occurrenceId: string;
    confirmedAt: Date;
    /** The seats' email rendered before the transaction ({@link prepareClassVoidEmail}). */
    seatEmail?: PreparedSpecEmails | null;
  },
): Promise<ClassSessionNotices> {
  const appointment = await tx.appointment.findUnique({
    where: { id: args.appointmentId },
    select: HOSTED_CLASS_SELECT,
  });
  const cls = appointment?.class;
  if (!appointment || !cls) return noNotices();
  const seatUserIds = await makeUpSeatUserIds(tx, args.appointmentId, cls);
  const session = await tx.appointmentOccurrence.findUnique({
    where: { id: args.occurrenceId },
    select: { startsAt: true },
  });
  const notice = session
    ? await stageVoidMakeUpNotice(tx, {
        appointmentId: args.appointmentId,
        occurrenceId: args.occurrenceId,
        startsAt: session.startsAt,
        windowStart: args.confirmedAt,
        seatUserIds,
        planTitle: cls.classPlan.title,
        hostName: hostNameOf(cls),
        seatEmail: args.seatEmail,
      })
    : noNotices();
  const exit = await exitRightAfterMiss(
    tx,
    { found: true, appointment, cls },
    seatUserIds,
    {
      landed: { occurrenceId: args.occurrenceId },
      // Counted from its confirmation, so a flag ops cleared before it is raised again.
      missedAt: args.confirmedAt,
      hostAttributed: true,
    },
  );
  return {
    bells: [...notice.bells, ...exit.bells],
    emails: [...notice.emails, ...exit.emails],
  };
}

/**
 * Every ACCEPTED co-host is free (else SCHEDULE_CONFLICT) and has published
 * (else COHOST_OUTSIDE_HOURS) every new time of a move; nobody can override it.
 */
export async function verifyCohostsFreeForMove(
  tx: Tx,
  args: {
    planType: "CLASS" | "WEBINAR";
    planId: string | undefined;
    windows: { startsAt: Date; endsAt: Date }[];
    /** The event's own booking, whose sessions are not in its own way; null for a session it does not have yet. */
    appointmentId: string | null;
    /** The zone a refusal names its time in. */
    viewer?: ViewerZone;
  },
): Promise<void> {
  const { planType, planId, windows, appointmentId } = args;
  if (!planId || !("collaborator" in tx)) return;
  try {
    await assertCollaboratorsAvailableForWindows(tx, {
      planType,
      planId,
      windows,
      excludeAppointmentIds: appointmentId ? [appointmentId] : [],
    });
  } catch (err) {
    if (err instanceof CollaboratorUnavailableError) {
      throw new BookingRuleError("SCHEDULE_CONFLICT", err.message, 409);
    }
    throw err;
  }
  const closed = await findWindowOutsideCohostHours(tx, {
    planType,
    planId,
    windows,
  });
  if (closed) {
    throw new BookingRuleError(
      "COHOST_OUTSIDE_HOURS",
      cohostHoursSentence(closed, args.viewer ?? UTC_VIEWER),
      409,
    );
  }
}

/** The host has published every one of `windows`, else HOST_OUTSIDE_HOURS, naming the host to anyone else. */
export async function verifyWithinHostHours(
  tx: Tx,
  args: {
    expertProfileId: string;
    windows: readonly { startsAt: Date; endsAt: Date }[];
    actorUserId: string;
    viewer?: ViewerZone;
  },
): Promise<void> {
  const { expertProfileId, windows, actorUserId, viewer } = args;
  const closed = await findWindowOutsideHours(tx, expertProfileId, windows);
  if (!closed) return;
  const host = await tx.expertProfile.findUnique({
    where: { id: expertProfileId },
    select: { userId: true, user: { select: { name: true } } },
  });
  const whose =
    host?.userId === actorUserId
      ? "Your"
      : `${host?.user.name ?? "The expert"}'s`;
  throw new BookingRuleError(
    "HOST_OUTSIDE_HOURS",
    publishedHoursSentence(whose, closed.startsAt, viewer ?? UTC_VIEWER),
    409,
  );
}

/**
 * The host is free for a moved session's window by every reader's predicate:
 * live holds, pending requests, unpaid approvals, pending reschedules,
 * co-hosted events and the host's own client bookings all occupy.
 */
export async function verifyHostFreeForMove(
  tx: Tx,
  args: {
    expertProfileId: string;
    expertUserId: string;
    startsAt: Date;
    endsAt: Date;
    appointmentId: string | null;
  },
): Promise<void> {
  const slots: Date[] = [];
  for (
    let t = args.startsAt.getTime();
    t < args.endsAt.getTime();
    t += SCHEDULING_INTERVAL_MS
  ) {
    slots.push(new Date(t));
  }
  const check = await new ScheduleValidationService(tx).revalidateConflicts(
    slots,
    args.expertUserId,
    args.appointmentId ? [args.appointmentId] : [],
    undefined,
    undefined,
    args.expertProfileId,
  );
  if (!check.isValid) {
    throw new BookingRuleError(
      "SCHEDULE_CONFLICT",
      "That time conflicts with another session on your calendar.",
      409,
    );
  }
}

/**
 * Inserts the make-up AppointmentOccurrence row and translates unique or
 * GiST exclusion constraint violations into typed BookingRuleErrors.
 */
export async function createMakeUpOccurrence(
  tx: Pick<Tx, "appointmentOccurrence">,
  data: {
    appointmentId: string;
    ordinal: number;
    startsAt: Date;
    endsAt: Date;
    expertProfileId: string | null;
    movedAt: Date | null;
  },
): Promise<{ id: string }> {
  try {
    return await tx.appointmentOccurrence.create({
      data: {
        ...data,
        isTentative: false,
      },
      select: { id: true },
    });
  } catch (err) {
    if (
      err instanceof Prisma.PrismaClientKnownRequestError &&
      err.code === "P2002"
    ) {
      throw new BookingRuleError(
        "MAKEUP_EXISTS",
        "A make-up for this session is already scheduled.",
      );
    }
    if (isExclusionViolation(err)) {
      throw new BookingRuleError(
        "SCHEDULE_CONFLICT",
        "That time conflicts with another confirmed session on your calendar.",
        409,
      );
    }
    throw err;
  }
}

const MAKEUP_SOURCE_MISSING = "That session isn't part of this class.";

/**
 * Why a make-up cannot go at `startsAt`, one sentence per condition, or null.
 * The window closes 14 days after the session was cancelled or voided, or after
 * the confirmation of a void whose verdict waited for one; before that confirmation
 * it has not started, so the 14 days are counted from now.
 */
export function makeUpWindowRefusal(args: {
  source: {
    completionStatus: OccurrenceCompletionStatus;
    hostCancelledAt: Date | null;
    voidedAt: Date | null;
    outcome: OccurrenceOutcome | null;
    outcomeConfirmedAt: Date | null;
    seatsSettledAt: Date | null;
  } | null;
  startsAt: Date;
  now: Date;
  bypass: boolean;
  viewer: ViewerZone;
}): string | null {
  const { source, startsAt, now, bypass, viewer } = args;
  if (!source) return MAKEUP_SOURCE_MISSING;
  if (!isMiss(source)) {
    return "Only a session that was cancelled or voided can have a make-up.";
  }
  if (source.seatsSettledAt) {
    return "This session was already refunded, so it can no longer have a make-up.";
  }
  const deadline = makeUpStartDeadline(source, now);
  if (!bypass && !makeUpStartsByDeadline(startsAt, deadline)) {
    const by = formatForViewer(deadline, viewer, "EEE d MMM, h:mm a");
    return deadline <= now
      ? `The make-up window closed on ${by}, ${MAKEUP_WINDOW_DAYS} days after the session was cancelled.`
      : `A make-up must start by ${by}, ${MAKEUP_WINDOW_DAYS} days after the session was cancelled. Pick an earlier time.`;
  }
  if (startsAt <= now) return "Pick a make-up time in the future.";
  return null;
}

/** E-3 — schedule the make-up: same ordinal, held within 14 days. */
export async function scheduleClassMakeUp(
  hosted: HostedClass,
  sourceOccurrenceId: string,
  startsAt: Date,
  /** #1771 K-6 — an operator may hold it past day 14, never without a reason. */
  opts: {
    bypassWindow?: { opsActorUserId: string; reason: string };
    /** The zone a refusal names its deadline or time in. */
    viewer?: ViewerZone;
    /** Who places it from the host's side; absent from the back office. */
    actorUserId?: string;
  } = {},
) {
  const bypass = opts.bypassWindow;
  if (bypass && bypass.reason.trim().length < 5) {
    throw new OpsRefusal(
      "BYPASS_NEEDS_REASON",
      "Holding a make-up past the 14-day window needs a reason.",
      400,
    );
  }
  // On the half-hour lattice and an hour ahead, like every host-set event time.
  const timeRefusal = eventTimeRefusal(startsAt, "makeup");
  if (timeRefusal) {
    throw new BookingRuleError(timeRefusal.code, timeRefusal.message, 400);
  }
  const appointmentId = hosted.appointment.id;
  const plan = hosted.cls.classPlan;
  // Lock order: event checkout → appointment → slot batch (host + ACCEPTED
  // co-hosts), then the plan row as the transaction's first row lock.
  const result = await withEventCheckoutLock(
    { appointmentType: "CLASS", eventId: hosted.cls.id },
    () =>
      withAppointmentLock(appointmentId, async () => {
        const span = await prisma.appointmentOccurrence.findFirst({
          where: { id: sourceOccurrenceId, appointmentId },
          select: { startsAt: true, endsAt: true, expertProfileId: true },
        });
        const lockWindows = span
          ? [
              {
                startsAt,
                endsAt: new Date(
                  startsAt.getTime() +
                    (span.endsAt.getTime() - span.startsAt.getTime()),
                ),
              },
            ]
          : [];
        // The host the make-up is written under: the source row's, else the plan's.
        const hostProfileId = span?.expertProfileId ?? plan.expertProfileId;
        const profiles = [
          ...(hostProfileId ? [hostProfileId] : []),
          ...(await acceptedCohostProfileIds("CLASS", plan.id)),
        ];
        return withHostSlotBatch(hostBatchEntries(profiles, lockWindows), () =>
          prisma.$transaction(async (tx) => {
            await lockHostBatchInTx(
              tx,
              hostBatchEntries(profiles, lockWindows),
            );
            await lockPlanForMove(tx, "CLASS", plan.id, profiles);
            const now = new Date();
            const source = await tx.appointmentOccurrence.findFirst({
              where: { id: sourceOccurrenceId, appointmentId },
              select: {
                ordinal: true,
                startsAt: true,
                endsAt: true,
                completionStatus: true,
                hostCancelledAt: true,
                voidedAt: true,
                outcome: true,
                outcomeConfirmedAt: true,
                seatsSettledAt: true,
                expertProfileId: true,
              },
            });
            const refusal = makeUpWindowRefusal({
              source,
              startsAt,
              now,
              bypass: !!bypass,
              viewer: opts.viewer ?? UTC_VIEWER,
            });
            if (refusal || !source) {
              throw new BookingRuleError(
                "MAKEUP_WINDOW_LAPSED",
                refusal ?? MAKEUP_SOURCE_MISSING,
              );
            }
            // A make-up counts toward its day like every session of the class, in the series move's zone.
            const classRow = await tx.class.findUnique({
              where: { id: hosted.cls.id },
              select: { schedulingTimezone: true },
            });
            if (!classRow) {
              throw new BookingRuleError(
                "MAKEUP_WINDOW_LAPSED",
                MAKEUP_SOURCE_MISSING,
              );
            }
            await assertClassDailyCap(
              tx,
              appointmentId,
              { movingIds: [], starts: [startsAt] },
              classRow.schedulingTimezone,
              "Pick another day for the make-up.",
            );
            const endsAt = new Date(
              startsAt.getTime() +
                (source.endsAt.getTime() - source.startsAt.getTime()),
            );
            const expertProfileId =
              source.expertProfileId ?? hosted.cls.classPlan.expertProfileId;
            await verifyCohostsFreeForMove(tx, {
              planType: "CLASS",
              planId: hosted.cls.classPlan.id,
              windows: [{ startsAt, endsAt }],
              appointmentId,
              viewer: opts.viewer,
            });
            if (expertProfileId) {
              // Only the plan's expert may place it outside published hours.
              if (
                opts.actorUserId &&
                opts.actorUserId !== plan.expertProfile?.user.id
              ) {
                await verifyWithinHostHours(tx, {
                  expertProfileId,
                  windows: [{ startsAt, endsAt }],
                  actorUserId: opts.actorUserId,
                  viewer: opts.viewer,
                });
              }
              await verifyHostFreeForMove(tx, {
                expertProfileId,
                expertUserId: plan.expertProfile?.user.id ?? "",
                startsAt,
                endsAt,
                appointmentId,
              });
            }
            const makeUp = await createMakeUpOccurrence(tx, {
              appointmentId,
              ordinal: source.ordinal,
              startsAt,
              endsAt,
              expertProfileId,
              movedAt: now,
            });
            // #1569 — the hold anchors on the last live session's end.
            await recomputeEarningsHold(tx, appointmentId);
            // Both re-time doors tell the seats that hold a place right now.
            const seats = await tx.appointmentParticipant.findMany({
              where: { appointmentId, ...seatHoldingParticipant(now) },
              select: { userId: true },
            });
            const seatUserIds = seats.map((s) => s.userId);
            // Attendees busy at the new time never block it; they, and every
            // seat bought before the move, may leave in full until retimeDeadlineAt.
            const clashing = new Set(
              await attendeeClashes(tx, appointmentId, seatUserIds, {
                startsAt,
                endsAt,
              }),
            );
            const leaveBy = retimeLeaveUntil(now, startsAt);
            await extendRetimeLeave(tx, "class", hosted.cls.id, leaveBy);
            const dashboardUrl = goHref("client", "appointments");
            const groups = splitByClash(seatUserIds, clashing);
            const bells: StagedTrigger[] = [];
            for (const group of groups) {
              bells.push(
                ...(await stageBellsByZone(
                  tx,
                  NOVU_WORKFLOWS.CLASS_MAKEUP_SCHEDULED,
                  group.userIds,
                  (zone) => ({
                    planTitle: hosted.cls.classPlan.title,
                    dateTime: zoned(startsAt, zone),
                    leaveBy: zoned(leaveBy, zone),
                    clash: group.clash,
                    // every seat holder here is a learner.
                    dashboardUrl,
                  }),
                  `makeup:${sourceOccurrenceId}${group.clash ? ":clash" : ""}`,
                )),
              );
            }
            // The plan's team hears of the make-up, with no leave offer.
            const team = await teamToTell(tx, plan.id, seatUserIds);
            if (team.length > 0) {
              bells.push(
                ...(await stageBellsByZone(
                  tx,
                  NOVU_WORKFLOWS.CLASS_MAKEUP_SCHEDULED,
                  team,
                  (zone) => ({
                    planTitle: hosted.cls.classPlan.title,
                    dateTime: zoned(startsAt, zone),
                    dashboardUrl: notificationHref(
                      hosted.appointment.organizationId,
                      "appointments",
                    ),
                  }),
                  `makeup:${sourceOccurrenceId}:team`,
                )),
              );
            }
            const rescheduleEmailArgs: AppointmentRescheduledEmailArgs[] =
              groups.map((group) => ({
                appointmentId,
                userIds: group.userIds,
                attendeeUserIds: group.userIds,
                outcome: "MOVED",
                appointmentType: "CLASS",
                oldStartsAt: source.startsAt,
                newStartsAt: startsAt,
                leaveBy,
                clash: group.clash,
                proposedBy:
                  hosted.cls.classPlan.expertProfile?.user.name ?? "Your host",
                dashboardUrl,
              }));
            return {
              occurrenceId: makeUp.id,
              startsAt,
              endsAt,
              attendeesWithClash: clashing.size,
              bells,
              rescheduleEmailArgs,
            };
          }, RETIME_TX_OPTIONS),
        );
      }),
  );
  const emails = await Promise.all(
    result.rescheduleEmailArgs.map((emailArgs) =>
      stageAppointmentRescheduledEmail(prisma, emailArgs).catch((err) => {
        console.error(
          "[class-sessions.make-up] Failed to stage reschedule emails:",
          err,
        );
        return [];
      }),
    ),
  );
  await flushNotificationsAfter(
    {
      bells: result.bells,
      emails: [{ rows: emails.flat(), emailType: "APPOINTMENT_RESCHEDULED" }],
    },
    "class-sessions.make-up",
  );
  return {
    occurrenceId: result.occurrenceId,
    startsAt: result.startsAt,
    endsAt: result.endsAt,
    attendeesWithClash: result.attendeesWithClash,
  };
}

/**
 * Ops restoring a voided session to a non-miss outcome, in the correction's own
 * transaction: its unstarted make-up is no longer owed, so it is cancelled
 * (tombstoned, no refund) and seat holders and the team are told. A make-up that
 * has started or been held is left for `assertUnvoidable` to refuse the correction.
 */
export async function cancelUnstartedMakeUp(
  tx: Tx,
  args: {
    appointmentId: string;
    sourceOccurrenceId: string;
    ordinal: number;
    now: Date;
    actorUserId: string;
  },
): Promise<{ cancelled: boolean; bells: StagedTrigger[] }> {
  const unstarted = {
    appointmentId: args.appointmentId,
    ordinal: args.ordinal,
    id: { not: args.sourceOccurrenceId },
    deletedAt: null,
    isTentative: false,
    startsAt: { gt: args.now },
  } satisfies Prisma.AppointmentOccurrenceWhereInput;
  const makeUp = await tx.appointmentOccurrence.findFirst({
    where: {
      ...unstarted,
      completionStatus: OccurrenceCompletionStatus.SCHEDULED,
    },
    select: { id: true, startsAt: true },
  });
  if (!makeUp) return { cancelled: false, bells: [] };
  await transitionOccurrenceCompletion(tx, {
    where: { ...unstarted, id: makeUp.id },
    to: OccurrenceCompletionStatus.CANCELLED,
    fromIn: [OccurrenceCompletionStatus.SCHEDULED],
    data: { deletedAt: args.now },
    allowZero: false,
    actorUserId: args.actorUserId,
    reason: "ops:session.set-outcome:make-up-not-needed",
  });
  const appointment = await tx.appointment.findUnique({
    where: { id: args.appointmentId },
    select: HOSTED_CLASS_SELECT,
  });
  const cls = appointment?.class;
  if (!appointment || !cls) return { cancelled: true, bells: [] };
  const seats = await tx.appointmentParticipant.findMany({
    where: { appointmentId: args.appointmentId, ...SEATED },
    select: { userId: true },
  });
  const seatUserIds = seats.map((x) => x.userId);
  const hostUserId = cls.classPlan.expertProfile?.user.id ?? null;
  const team = await teamToTell(tx, cls.classPlan.id, [
    ...seatUserIds,
    hostUserId,
  ]);
  // The plain "was cancelled" sentence: the make-up is not owed, so no make-up window is promised.
  const notice = (userIds: string[], dashboardUrl: string, key: string) =>
    userIds.length > 0
      ? stageBellsByZone(
          tx,
          NOVU_WORKFLOWS.CLASS_SESSION_CANCELLED,
          userIds,
          (zone) => ({
            forTeam: true,
            planTitle: cls.classPlan.title,
            dateTime: zoned(makeUp.startsAt, zone),
            dashboardUrl,
          }),
          key,
        )
      : Promise.resolve([] as StagedTrigger[]);
  const bells = [
    ...(await notice(
      seatUserIds,
      goHref("client", "appointments"),
      `makeup-cancel:${makeUp.id}`,
    )),
    ...(await notice(
      [...(hostUserId ? [hostUserId] : []), ...team],
      notificationHref(appointment.organizationId, "appointments"),
      `makeup-cancel:${makeUp.id}:team`,
    )),
  ];
  return { cancelled: true, bells };
}

/**
 * E-3b — a seat that cannot make the make-up takes that session back now,
 * one unit under the SAME key the day-14 sweep uses, so it can never be
 * refunded twice. Allowed while the make-up has not started.
 */
export async function skipClassMakeUp(args: {
  appointmentId: string;
  sourceOccurrenceId: string;
  userId: string;
  /** #1771 — an ops door refunds on the learner's seat but names the operator. */
  initiatedByUserId?: string;
}) {
  // Every read under the lock ops' outcome door takes; the make-up's start is judged last, at its own read.
  return withAppointmentLock(args.appointmentId, () => skipUnderLock(args));
}

async function skipUnderLock(args: {
  appointmentId: string;
  sourceOccurrenceId: string;
  userId: string;
  initiatedByUserId?: string;
}) {
  const notSkippable = () =>
    new BookingRuleError(
      "MAKEUP_NOT_SKIPPABLE",
      "This session has no upcoming make-up to skip, or you do not hold it.",
    );
  const source = await prisma.appointmentOccurrence.findFirst({
    where: {
      id: args.sourceOccurrenceId,
      appointmentId: args.appointmentId,
      ...MISS_WHERE,
      seatsSettledAt: null,
    },
    select: { ordinal: true, startsAt: true },
  });
  const { seat, payment } = await readSeatOrder(
    prisma,
    args.appointmentId,
    args.userId,
  );
  if (!source || !seat || !payment) throw notSkippable();
  const joinedAt = seatJoinedAt(seat, payment);
  // A seat may skip only a session it was sold; one with no stored list is left to a person, who is told here.
  if (seat.sessionsSold.length === 0) {
    await reportSeatSessionsUnknown(seat.id);
  }
  if (!storedSessionsSold(seat).includes(source.ordinal)) {
    throw new BookingRuleError(
      "MAKEUP_NOT_SKIPPABLE",
      "This session was before your seat was bought.",
    );
  }
  const ledger = await seatLedger(
    prisma,
    {
      appointmentId: args.appointmentId,
      createdAt: joinedAt,
      sessionsSold: seat.sessionsSold,
    },
    payment.amountPaise,
  );
  const pending = await pendingVoidRefusal(prisma, {
    appointmentId: args.appointmentId,
    occurrenceId: args.sourceOccurrenceId,
    readerUserId: args.userId,
    action: "skip",
  });
  // The last read before the refund, against the time at this read: time moves while the lock is held and the reads above answer.
  const makeUp = await prisma.appointmentOccurrence.findFirst({
    where: {
      appointmentId: args.appointmentId,
      ordinal: source.ordinal,
      deletedAt: null,
      completionStatus: OccurrenceCompletionStatus.SCHEDULED,
      startsAt: { gt: new Date() },
    },
    select: { id: true },
  });
  if (!makeUp) throw notSkippable();
  const dedupeKey = occurrenceRefundKey(args.sourceOccurrenceId, payment.id);
  // A sold session is refunded once, whichever of its occurrences the refund named.
  if (
    await sessionNumberRefunded(prisma, {
      appointmentId: args.appointmentId,
      paymentId: payment.id,
      ordinal: source.ordinal,
      exceptKey: dedupeKey,
    })
  ) {
    throw new BookingRuleError(
      "MAKEUP_NOT_SKIPPABLE",
      "This session can no longer be refunded.",
    );
  }
  if (!ledger.prices.get(source.ordinal)) {
    // A free seat of a zero-priced class paid nothing and spent no credit: no refund, and nobody to tell.
    if (!seatCarriesMoney(payment)) {
      throw new BookingRuleError(
        "MAKEUP_NOT_SKIPPABLE",
        "This seat was free, so there is nothing to refund for this session.",
      );
    }
    // A credit-funded seat: the credits rail restores whole or not at all, so a person returns this session's credit.
    await prisma.$transaction((tx) =>
      queueCreditSessionTx(tx, {
        appointmentId: args.appointmentId,
        occurrenceId: args.sourceOccurrenceId,
        ordinal: source.ordinal,
        payment,
        seat: { joinedAt, sessionsSold: seat.sessionsSold },
        cause: `session ${source.ordinal} given up instead of its make-up`,
      }),
    );
    return { refundId: null, amountRefundedPaise: 0, rail: "CREDITS" as const };
  }
  if (pending) {
    throw new BookingRuleError("MAKEUP_SKIP_WAITS_FOR_VERDICT", pending);
  }
  // What a person already returned of this session comes off its price.
  const { outstandingPaise } = await readSessionShare(prisma, {
    appointmentId: args.appointmentId,
    paymentId: payment.id,
    ordinal: source.ordinal,
    exceptKey: dedupeKey,
  });
  return refundSeatSession({
    payment,
    dedupeKey,
    amountPaise: outstandingPaise,
    reason: `class session ${args.sourceOccurrenceId} skipped — make-up not attended`,
    initiatedByUserId: args.initiatedByUserId ?? args.userId,
    refusal: "MAKEUP_NOT_SKIPPABLE",
  });
}
