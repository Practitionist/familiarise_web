/** Stale-request expiry core, shared by the cleanup registry and admin recovery door. */

import { scrubStringValue } from "@/lib/observability/sentry-scrubber";
import {
  hasWeekNoticeToSend,
  nudgeUnplacedPlanWeeks,
} from "@/lib/booking/week-nudge";
import prisma from "../../lib/prisma";
import type { PrismaLike } from "../../lib/prisma";
import {
  AppointmentStatus,
  PaymentStatus,
  OccurrenceCompletionStatus,
  Prisma,
} from "@prisma/client";
import { withCronLock } from "@/lib/cron/with-cron-lock";
import {
  startDeadline,
  startDeadlineShare,
  untilAborted,
} from "@/lib/cron/run-deadline";
import {
  createRunFailureReporter,
  type RunFailureReporter,
} from "@/lib/observability/run-failures";
import { withSerializableRetry } from "@/lib/db/serializable-retry";
import { refundableBalancePaiseSql } from "@/lib/payments/refundable-balance-sql";
import {
  driveRefundOwed,
  markerFromRow,
  REFUND_OWED_SELECT,
  stampRefundsOwed,
  type RefundOwedMarker,
} from "@/lib/payments/operations/refund-owed";
import { MAX_REFUND_OWED_ATTEMPTS } from "@/lib/payments/operations/owed-refund-failure";
import { refundBookingPayment } from "@/lib/payments/operations/booking-refund";
import {
  RESCHEDULE_OPEN_STATUSES,
  transitionConsultationRequest,
  transitionOccurrenceCompletion,
  transitionMentorshipRequest,
} from "@/lib/booking/transitions";
import { IllegalTransitionError } from "@/lib/enterprise/transitions";
import { SLOT_TRANSITION_TX_OPTIONS } from "@/lib/booking/slot-release";
import {
  expireBackupInterest,
  flushBackupInterestNotices,
  hasLapsedBackupInterest,
  stageNoticesForAppointmentHolds,
  stageNoticesForFreedWindows,
} from "@/lib/booking/backup-interest";
import {
  expireEventWaitlist,
  hasLapsedEventWaitlist,
} from "@/lib/booking/event-waitlist";
import { lapseApprovedRequest } from "@/lib/booking/lapse-approved-request";
import {
  cancelAgedParkedConsultations,
  hasAgedParkedConsultation,
} from "@/lib/booking/parked-consultation-sweep";
import {
  notifyLearnerRequestExpired,
  PAY_LINK_LAPSED_REASON,
  UNANSWERED_REQUEST_REASON,
  UNSCHEDULED_MENTORSHIP_REASON,
  type RequestExpiredNotice,
} from "@/lib/booking/expiry-notices";
import {
  notifyRequestExpiringSoon,
  notifyUnscheduledMentorshipNudge,
} from "@/lib/novu/service";
import { NOVU_WORKFLOWS, notificationScope } from "@/lib/novu/workflows";
import { deriveTransactionId } from "@/lib/novu/outbox";
import { stageBell } from "@/lib/novu/stage-bell";
import { flushNotificationsAfter } from "@/lib/novu/stage-then-attempt";
import { stageAppointmentCancelledEmail } from "@/lib/email/senders/booking";
import { appointmentItemHref, notificationHref } from "@/lib/novu/resolve-href";
import type { Tx } from "@/lib/prisma";
import {
  REQUEST_EXPIRING_EMAIL_TYPE,
  requestExpiringEntityRef,
  MENTORSHIP_UNSCHEDULED_NUDGE_EMAIL_TYPE,
  stageRequestExpiringEmail,
  stageUnscheduledMentorshipNudgeEmail,
  unscheduledNudgeEntityRef,
} from "@/lib/email";
import { getAppUrl } from "@/lib/url";
import { recordSystemEvent } from "@/lib/enterprise/system-events";
import {
  DEFAULT_NOTIFICATION_TIMEZONE,
  formatNotificationDateTime,
  resolveRecipientTimezones,
} from "@/lib/novu/humanize";

// The per-cohort WHERE guards below (PENDING by requestedAt,
// APPROVED_PENDING_PAYMENT by updatedAt) are deliberate subsets of
// REQUEST_ALLOWED_FROM.EXPIRED in lib/booking/transitions.ts (#836) —
// each cohort has its own cutoff, so they are not merged into one sweep.
//
// Belt-and-braces on top of the requestedAt refresh in the reschedule route:
// a booking with a LIVE reschedule proposal (RESCHEDULE_OPEN_STATUSES) is
// excluded from the PENDING cohorts entirely. The proposal system budgets its
// own lifetime (72h); the expiry sweep must never race it — an unanswered
// reschedule used to be auto-EXPIRED and fully refunded within the hour while
// its proposal was still open.

// Expire PENDING consultations after 48 hours. A PENDING consultation is not
// just paperwork — its request-for-approval tentative slots block the
// expert's calendar, so the threshold is measured in hours, not days.
// Mentorships hold no slots at request time (lazy allocation), so they
// keep the generous window below.
// Exported so the request email can name the same deadline (#1653).
export const PENDING_CONSULTATION_EXPIRATION_HOURS = 48;

// Expire requests in PENDING state for more than 30 days (mentorships).
export const PENDING_EXPIRATION_DAYS = 30;

// Also expire APPROVED_PENDING_PAYMENT after 7 days
const PAYMENT_PENDING_EXPIRATION_DAYS = 7;

// Per-run cap, same shape as cleanup-tentative-occurrences' MAX_SLOTS_PER_RUN:
// every arm now expires one request per transaction instead of one bulk
// statement, so an unbounded cohort times the function out before it pages.
// Oldest-first, so consecutive hourly runs drain a backlog.
const MAX_REQUESTS_PER_RUN = 500;
// Slot rows released per run by the stale-RESCHEDULED pass; the next run continues.
const MAX_SLOT_RELEASES_PER_RUN = 2000;

/**
 * Per-arm caps bound request reads. Only the paid-unallocated family also
 * bounds payment staging and shares an admission deadline across its phases.
 */
export interface StaleRequestRunLimits {
  /** Rows one cohort arm may read and transition this run; the parked arm reads past waits and caps its cancellations. */
  maxRequests: number;
  /** Slot rows the stale-RESCHEDULED pass may release this run. */
  maxSlotReleases: number;
}

const DEFAULT_RUN_LIMITS: StaleRequestRunLimits = {
  maxRequests: MAX_REQUESTS_PER_RUN,
  maxSlotReleases: MAX_SLOT_RELEASES_PER_RUN,
};

/**
 * a paid plan's expert has 48 h from the capture to allocate
 * cycle 1, or the buyer is refunded in full. Pre-`capturedAt` rows use createdAt.
 */
export const PAID_UNALLOCATED_HOURS = 48;

// A full-subscription reschedule re-enters PENDING, and its open proposal must
// resolve through the reschedule machine, not be swept out from under it.
// Rides the CAS WHERE as well as the cohort read (#1554: one wrapper or none).
// Built per call: the status list is read at run time, not at import.
function noLiveProposal() {
  return {
    OR: [
      { appointment: null },
      {
        appointment: {
          rescheduleRequests: {
            none: { status: { in: [...RESCHEDULE_OPEN_STATUSES] } },
          },
        },
      },
    ],
  } satisfies Prisma.MentorshipWhereInput;
}

// Zero live confirmed sessions on the booking; re-stated in every CAS WHERE so
// a session allocated between the read and the write leaves the cohort (#1423).
const NO_LIVE_SESSION = {
  NOT: {
    appointment: {
      occurrences: { some: { isTentative: false, deletedAt: null } },
    },
  },
} satisfies Prisma.MentorshipWhereInput;

// P0-3 — no released occurrence still waiting for its replacement. A reschedule
// releases a slot IN PLACE (isTentative: true + RESCHEDULED), and a DECLINE
// restores it — the counterparty said no to the new time, not to the booking, so
// the original time is put back. What leaves a slot released after a decline is
// the case where the original time was taken while the proposal was open: the
// restore cannot land, the parent is parked, and a human must place the
// sessions. A whole-booking reschedule also leaves the parent PENDING, which is
// exactly the shape the 48 h arm below selects — so a paid plan parked by a
// decline (or by a restore that could not finish, because the original time was
// taken while the proposal was open) was EXPIRED and refunded in full with
// nobody having cancelled it. Stated on the LIVE SLOT rather than on the parent
// status, because the status is the reschedule work's decision to make and the
// slot says the same thing under any of them: a RESCHEDULED occurrence is a
// session that has not been re-placed, so a human owns this booking.
const NO_UNPLACED_SLOT = {
  NOT: {
    appointment: {
      occurrences: {
        some: {
          completionStatus: OccurrenceCompletionStatus.RESCHEDULED,
          deletedAt: null,
        },
      },
    },
  },
} satisfies Prisma.MentorshipWhereInput;

/** A SUCCEEDED payment on the wrapper, captured before `cutoff` (#1775 C-3). */
function paidCapturedBefore(cutoff: Date): Prisma.MentorshipWhereInput {
  return {
    appointment: {
      payments: {
        some: {
          paymentStatus: PaymentStatus.SUCCEEDED,
          deletedAt: null,
          OR: [
            { capturedAt: { lt: cutoff } },
            { capturedAt: null, createdAt: { lt: cutoff } },
          ],
        },
      },
    },
  };
}

const HAS_SUCCEEDED_PAYMENT = {
  appointment: {
    payments: {
      some: { paymentStatus: PaymentStatus.SUCCEEDED, deletedAt: null },
    },
  },
} satisfies Prisma.MentorshipWhereInput;

// Cohort predicates shared by each arm's read and the ticker's idle probe; the
// two unanswered-request arms are also the scheduling gauge's.
const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

/** A1: the payment filter splits the cohort into the expirable read and the marker-held read. */
export function stalePendingConsultationWhere(
  expirationDate: Date,
  payment?: Prisma.PaymentListRelationFilter,
) {
  return {
    status: AppointmentStatus.PENDING,
    requestedAt: { lt: expirationDate },
    // Never reap a booking whose reschedule proposal is still live or
    // that is parked with an unplaced RESCHEDULED slot awaiting placement.
    ...NO_UNPLACED_SLOT,
    appointment: {
      rescheduleRequests: {
        none: { status: { in: [...RESCHEDULE_OPEN_STATUSES] } },
      },
      ...(payment ? { payments: payment } : {}),
    },
  } satisfies Prisma.ConsultationWhereInput;
}

export function stalePendingMentorshipWhere(expirationDate: Date) {
  return {
    status: AppointmentStatus.PENDING,
    requestedAt: { lt: expirationDate },
    ...noLiveProposal(),
    // A paid PENDING plan belongs to the 48 h arm.
    NOT: HAS_SUCCEEDED_PAYMENT,
  } satisfies Prisma.MentorshipWhereInput;
}

// No session was ever confirmed: no confirmed row in any status, tombstones
// included, and no release, because every party release opens a
// RescheduleRequest over a confirmed session (a returned or stale-released row
// stays tentative). A plan that ever had one waits for plan-end settlement.
const NEVER_CONFIRMED = {
  NOT: {
    appointment: {
      OR: [
        { occurrences: { some: { isTentative: false } } },
        { rescheduleRequests: { some: {} } },
      ],
    },
  },
} satisfies Prisma.MentorshipWhereInput;

/** The 30-day arm's cohort, repeated in its CAS: a plan that never started, with nothing open. */
function approvedUnallocatedWhere(cutoff: Date) {
  return {
    status: AppointmentStatus.APPROVED,
    updatedAt: { lt: cutoff },
    AND: [NEVER_CONFIRMED, noLiveProposal()],
  } satisfies Prisma.MentorshipWhereInput;
}

function pendingUnallocatedWhere(
  cohort: ReturnType<typeof unallocatedCohortWhere>,
) {
  return {
    status: AppointmentStatus.PENDING,
    ...cohort,
  } satisfies Prisma.MentorshipWhereInput;
}

/** The 48 h arm's cohort: a paid plan still waiting for cycle 1. */
function unscheduledPaidPlanWhere(firstStageCutoff: Date) {
  return {
    status: AppointmentStatus.PENDING,
    deletedAt: null,
    AND: [
      NO_LIVE_SESSION,
      noLiveProposal(),
      paidCapturedBefore(firstStageCutoff),
    ],
  } satisfies Prisma.MentorshipWhereInput;
}

/** The release CAS re-states this; the read adds the RESCHEDULED status. */
function staleRescheduledHoldWhere(cutoff: Date) {
  return {
    isTentative: true as const,
    deletedAt: null,
    updatedAt: { lt: cutoff },
    appointment: {
      mentorshipId: { not: null },
      mentorship: { status: AppointmentStatus.APPROVED },
    },
  };
}

function staleRescheduledSlotWhere(cutoff: Date) {
  return {
    ...staleRescheduledHoldWhere(cutoff),
    completionStatus: OccurrenceCompletionStatus.RESCHEDULED,
  } satisfies Prisma.AppointmentOccurrenceWhereInput;
}

// The money predicate is repeated in the lapse core's CAS WHERE, so these
// read filters are an optimisation rather than the guard.
function unpaidLapsedConsultationWhere(expirationDate: Date) {
  return {
    status: AppointmentStatus.APPROVED_PENDING_PAYMENT,
    updatedAt: { lt: expirationDate },
    appointment: {
      payments: { none: { paymentStatus: PaymentStatus.SUCCEEDED } },
    },
  } satisfies Prisma.ConsultationWhereInput;
}

/** One wrapper per mentorship, or none yet: either way no paid payment hangs off it. */
function unpaidLapsedMentorshipWhere(expirationDate: Date) {
  return {
    status: AppointmentStatus.APPROVED_PENDING_PAYMENT,
    updatedAt: { lt: expirationDate },
    OR: [
      { appointment: null },
      {
        appointment: {
          payments: { none: { paymentStatus: PaymentStatus.SUCCEEDED } },
        },
      },
    ],
  } satisfies Prisma.MentorshipWhereInput;
}

/** Every arm, the partial-marker holds and the retained-obligation report included. */
export async function hasStaleRequestWork(
  db: PrismaLike,
  now: Date,
  outOfTime: () => boolean,
): Promise<boolean> {
  const at = now.getTime();
  if (outOfTime()) return true;
  const consultation = await db.consultation.findFirst({
    where: {
      OR: [
        stalePendingConsultationWhere(
          new Date(at - PENDING_CONSULTATION_EXPIRATION_HOURS * HOUR_MS),
        ),
        unpaidLapsedConsultationWhere(
          new Date(at - PAYMENT_PENDING_EXPIRATION_DAYS * DAY_MS),
        ),
        expiringPendingConsultationWhere(now),
      ],
    },
    select: { id: true },
  });
  if (consultation) return true;
  if (outOfTime()) return true;
  if (await hasAgedParkedConsultation(db, now)) return true;
  if (outOfTime()) return true;
  const mentorship = await db.mentorship.findFirst({
    where: {
      OR: [
        stalePendingMentorshipWhere(
          new Date(at - PENDING_EXPIRATION_DAYS * DAY_MS),
        ),
        approvedUnallocatedWhere(
          new Date(at - PENDING_EXPIRATION_DAYS * DAY_MS),
        ),
        pendingUnallocatedWhere(unallocatedCohortWhere(at)),
        unscheduledPaidPlanWhere(
          new Date(at - MENTORSHIP_NUDGE_HOURS[0] * HOUR_MS),
        ),
        unpaidLapsedMentorshipWhere(
          new Date(at - PAYMENT_PENDING_EXPIRATION_DAYS * DAY_MS),
        ),
      ],
    },
    select: { id: true },
  });
  if (mentorship) return true;
  if (outOfTime()) return true;
  const slot = await db.appointmentOccurrence.findFirst({
    where: staleRescheduledSlotWhere(
      new Date(at - STALE_RESCHEDULED_HOURS * HOUR_MS),
    ),
    select: { id: true },
  });
  if (slot) return true;
  if (outOfTime()) return true;
  if (await hasLapsedBackupInterest(db, now)) return true;
  if (outOfTime()) return true;
  if (await hasLapsedEventWaitlist(db, now)) return true;
  if (outOfTime()) return true;
  if (await unallocatedObligationsRemain(undefined, db)) return true;
  if (outOfTime()) return true;
  return hasWeekNoticeToSend(db, now);
}

export interface ExpireStaleRequestsResult {
  success: boolean;
  consultationsExpired: number;
  /** Paid consultations parked after a failed restore, cancelled with a full refund. */
  parkedConsultationsCancelled: number;
  mentorshipsExpired: number;
  /** expert nudges sent for paid, still-unscheduled mentorships. */
  mentorshipNudgesSent: number;
  /** Experts alerted about a request lapsing within six hours. */
  requestExpiryAlertsSent: number;
  paymentPendingExpired: number;
  /** People waiting for a time, or for a seat, whose wait can no longer be met. */
  backupInterestExpired: number;
  eventWaitlistExpired: number;
  /** Tentative slots freed by the consultation expiry (B1). */
  consultationSlotsReleased: number;
  /**
   * PR 2c money fix — SUCCEEDED payments refunded because their booking
   * expired unallocated/unanswered. Money must never leave without a
   * session AND silently: every refund routes through the booking front door.
   */
  refundsIssued: number;
  refundFailures: number;
  errors: string[];
  /** Remaining or held work in the 48-hour paid-unallocated family. */
  unallocatedHasMore: boolean;
  unallocatedRefundsDeferred: number;
  timestamp: string;
}

/**
 * The three arms that refund an expired engagement, by name. The name IS half
 * the dedupe key, and the wrapper it used to carry cannot be that half: two of
 * the three arms are mentorship arms, so a key built from the wrapper would
 * let one arm's refund read back as another arm's already-done work — the
 * second arm would report "issued" while moving no money. The wrapper is
 * derived from the arm rather than passed beside it, so no caller can pair an
 * arm with the wrong relation.
 */
type ExpiredRefundArm =
  "pending-consultation" | "pending-mentorship" | "approved-unallocated";

class ExpiredRefundMarkerRaceError extends Error {
  constructor(arm: ExpiredRefundArm) {
    super(`${arm} refund marker changed; expiry was rolled back`);
  }
}

class ExpiredRefundPartialMarkerError extends Error {
  constructor(arm: ExpiredRefundArm) {
    super(`${arm} payment has a partial refund marker; expiry was rolled back`);
  }
}

const PARTIAL_REFUND_MARKER_PAYMENT = {
  paymentStatus: PaymentStatus.SUCCEEDED,
  deletedAt: null,
  refundOwedKey: { not: null },
  refundOwedPaise: { not: null },
} satisfies Prisma.PaymentWhereInput;

const ARM_WRAPPER: Record<ExpiredRefundArm, "consultation" | "mentorship"> = {
  "pending-consultation": "consultation",
  "pending-mentorship": "mentorship",
  "approved-unallocated": "mentorship",
};

/**
 * P0-4 — the one refund this arm owes this payment, and the unique index on
 * `Refund.dedupeKey` is what enforces "one". Unkeyed, the only guard left was
 * refundPayment's re-derivation of the refundable balance inside its own
 * Serializable transaction: a read-then-write, which two concurrent unkeyed
 * runs (exactly what an expired `cron:lock:` grant allows) both pass, because
 * `Refund` has no unique constraint on paymentId. with-cron-lock states that
 * the CAS guards, not the lock, are the correctness backstop; an unkeyed
 * refund was the one place that claim was false. Nothing here varies per run,
 * so a re-run produces the identical string and the index actually dedupes.
 */
const expiredRefundKey = (arm: ExpiredRefundArm, paymentId: string) =>
  `${arm}:${paymentId}`;

/**
 * Refund every SUCCEEDED payment attached to the given expired engagement's
 * appointments. Booking-journey audit gap #1: the sweep used to flip PAID
 * rows to EXPIRED with no money movement and no trace — buyer paid, got
 * nothing, silence. Every refund goes through the booking front door
 * (doctrine rule 3); failures are counted + logged, never thrown (a cron
 * must drain the cohort even when one gateway call fails).
 */
async function refundPaymentsForExpired(
  arm: ExpiredRefundArm,
  expiredIds: string[],
): Promise<{ issued: number; failures: number; failureMsgs: string[] }> {
  if (expiredIds.length === 0)
    return { issued: 0, failures: 0, failureMsgs: [] };
  const kind = ARM_WRAPPER[arm];
  const rel = kind === "consultation" ? "consultationId" : "mentorshipId";
  const appointments = await prisma.appointment.findMany({
    where: { [rel]: { in: expiredIds } },
    select: {
      id: true,
      payments: { select: { id: true, paymentStatus: true } },
    },
  });

  let issued = 0;
  let failures = 0;
  const failureMsgs: string[] = [];
  for (const appt of appointments) {
    for (const pay of appt.payments ?? []) {
      if (pay.paymentStatus !== "SUCCEEDED") continue;
      try {
        await refundBookingPayment({
          paymentId: pay.id,
          reason: `${kind} expired unallocated/unanswered — automatic full refund`,
          initiatedByUserId: null,
          dedupeKey: expiredRefundKey(arm, pay.id),
        });
        issued += 1;
      } catch (err) {
        failures += 1;
        const msg = `Refund failed for payment ${pay.id} (${kind} ${rel}): ${err}`;
        console.error(`❌ ${msg}`);
        failureMsgs.push(msg);
      }
    }
  }
  return { issued, failures, failureMsgs };
}

function expiredRefundMarker(
  arm: ExpiredRefundArm,
  paymentId: string,
): RefundOwedMarker {
  const kind = ARM_WRAPPER[arm];
  return {
    paymentId,
    amountPaise: null,
    key: expiredRefundKey(arm, paymentId),
    reason: `${kind} expired unallocated/unanswered — automatic full refund`,
  };
}

/** Stage an expiry arm's full-balance obligations in the winning CAS transaction. */
async function stageExpiredRefunds(
  tx: Tx,
  arm: ExpiredRefundArm,
  entityId: string,
): Promise<RefundOwedMarker[]> {
  const kind = ARM_WRAPPER[arm];
  const relation = kind === "consultation" ? "consultationId" : "mentorshipId";
  const payments = await tx.$queryRaw<
    {
      id: string;
      refundOwedKey: string | null;
      refundOwedPaise: bigint | null;
    }[]
  >(Prisma.sql`
    SELECT p.id, p."refundOwedKey", p."refundOwedPaise"
    FROM "Payment" p
    JOIN "Appointment" a ON a.id = p."appointmentId"
    WHERE a.${Prisma.raw(`"${relation}"`)} = ${entityId}
      AND p."paymentStatus" = 'SUCCEEDED'
      AND p."deletedAt" IS NULL
    ORDER BY p."createdAt" ASC, p.id ASC
  `);
  const markers = payments.flatMap((payment) => {
    if (payment.refundOwedKey === null)
      return [expiredRefundMarker(arm, payment.id)];
    // A null amount means full balance; preserve that marker's owner and retry state.
    // Hold expiry when an existing partial marker cannot cover this obligation.
    if (payment.refundOwedPaise === null) return [];
    throw new ExpiredRefundPartialMarkerError(arm);
  });
  const stamped = await stampRefundsOwed(tx, markers);
  if (stamped !== markers.length) {
    throw new ExpiredRefundMarkerRaceError(arm);
  }
  return markers;
}

async function driveExpiredRefunds(
  markers: readonly RefundOwedMarker[],
  pastDeadline: () => boolean,
) {
  const out = { issued: 0, failures: 0, failureMsgs: [] as string[] };
  for (const marker of markers) {
    // A marker not driven here is committed; the refund retry job drives it.
    if (pastDeadline()) break;
    const outcome = await driveRefundOwed(marker);
    if (outcome.kind === "refunded") out.issued += 1;
    else if (outcome.kind === "failed") {
      out.failures += 1;
      out.failureMsgs.push(
        `Refund failed for payment ${marker.paymentId}: ${outcome.error}`,
      );
    }
  }
  return out;
}

/**
 * Expire stale PENDING consultations and release the tentative slots they
 * pinned. The slot release happens HERE rather than waiting for the
 * tentative-slot sweeper: that sweep's parent guard skips PENDING
 * consultations by design (an expert may legitimately be reviewing), so
 * before B1 a slot pinned by a stale request waited for the status flip and
 * then another sweeper cycle — 30+ days in the worst case.
 */
/**
 * Where each arm that works row by row stops starting rows, as a share of the run's start budget, in the order they
 * run: a slow arm leaves the later ones their turn, and time an arm does not use passes on.
 */
const ARM_STOPS_AT = {
  pendingConsultations: 0.4,
  parkedConsultations: 0.5,
  pendingMentorships: 0.6,
  approvedUnallocated: 0.7,
  paidUnallocated: 0.8,
  staleReschedules: 0.9,
  paymentPending: 0.97,
} as const;

/** What one arm of a run gets: its start deadline and the run's failure collector. */
interface SweepRun {
  /** True once the arm must stop starting rows; a row in flight still finishes. */
  pastDeadline: () => boolean;
  /** Per-row failures, reported once per failing op when the run ends. */
  failures: RunFailureReporter;
}

async function expirePendingConsultations(
  limits: StaleRequestRunLimits,
  run: SweepRun,
): Promise<{
  expired: number;
  slotsReleased: number;
  issued: number;
  failures: number;
  errors: string[];
}> {
  const errors: string[] = [];
  const expirationDate = new Date(
    Date.now() - PENDING_CONSULTATION_EXPIRATION_HOURS * 60 * 60 * 1000,
  );

  try {
    // Find stale PENDING consultations (with their appointment ids so the
    // slot release below can target exactly the expired rows).
    const staleConsultations = await prisma.consultation.findMany({
      where: stalePendingConsultationWhere(expirationDate, {
        none: PARTIAL_REFUND_MARKER_PAYMENT,
      }),
      select: {
        id: true,
        appointment: {
          select: {
            id: true,
            organizationId: true,
            occurrences: {
              where: { deletedAt: null },
              orderBy: { startsAt: "asc" as const },
              take: 1,
              select: { startsAt: true },
            },
          },
        },
        // what the learner's expiry notice names.
        requestedBy: { select: { user: { select: { id: true, name: true } } } },
        consultationPlan: {
          select: {
            title: true,
            expertProfile: { select: { user: { select: { name: true } } } },
          },
        },
      },
      orderBy: { requestedAt: "asc" },
      take: limits.maxRequests,
    });
    const heldPartialMarker = await prisma.consultation.findMany({
      where: stalePendingConsultationWhere(expirationDate, {
        some: PARTIAL_REFUND_MARKER_PAYMENT,
      }),
      select: { id: true },
      take: 1,
    });
    let partialMarkerHoldSeen = heldPartialMarker.length > 0;
    warnIfCapped("consultation", staleConsultations.length, limits);
    if (partialMarkerHoldSeen) {
      errors.push(
        "Pending consultation expiry held by a partial refund marker",
      );
    }

    console.log(
      `Found ${staleConsultations.length} consultations in PENDING for >${PENDING_CONSULTATION_EXPIRATION_HOURS}h`,
    );

    if (staleConsultations.length === 0) {
      return { expired: 0, slotsReleased: 0, issued: 0, failures: 0, errors };
    }

    // One transaction per consultation: the EXPIRED transition and the release
    // of its tentative holds commit together, so a failed release can never
    // leave an EXPIRED request still holding the expert's calendar. A
    // lost CAS (approved between the read and the write) is skipped, not fatal.
    const expiredIds: string[] = [];
    const markers: RefundOwedMarker[] = [];
    let slotsReleased = 0;
    let skipped = 0;
    let failed = 0;
    for (const stale of staleConsultations) {
      if (run.pastDeadline()) break;
      try {
        const stagedForOne = await withSerializableRetry(() =>
          prisma.$transaction(
            async (tx) => {
              await transitionConsultationRequest(tx, {
                where: {
                  id: stale.id,
                  // Repeat the cohort read's age predicate inside the CAS WHERE so
                  // a reschedule-refreshed requestedAt between read and write
                  // matches zero rows instead of expiring a live request.
                  requestedAt: { lt: expirationDate },
                  ...NO_UNPLACED_SLOT,
                  appointment: {
                    rescheduleRequests: {
                      none: { status: { in: [...RESCHEDULE_OPEN_STATUSES] } },
                    },
                  },
                },
                to: AppointmentStatus.EXPIRED,
                fromIn: [AppointmentStatus.PENDING],
              });
              const owed = await stageExpiredRefunds(
                tx,
                "pending-consultation",
                stale.id,
              );
              if (!stale.appointment) return { released: 0, markers: owed };
              await stageNoticesForAppointmentHolds(tx, stale.appointment.id);
              const released = await transitionOccurrenceCompletion(tx, {
                where: {
                  appointmentId: stale.appointment.id,
                  isTentative: true,
                  deletedAt: null,
                },
                to: OccurrenceCompletionStatus.CANCELLED,
                data: { deletedAt: new Date() },
                allowZero: true,
              });
              return { released, markers: owed };
            },
            {
              ...SLOT_TRANSITION_TX_OPTIONS,
              isolationLevel: Prisma.TransactionIsolationLevel.Serializable,
            },
          ),
        );
        expiredIds.push(stale.id);
        slotsReleased += stagedForOne.released;
        // after the commit: the learner learns nobody answered.
        if (stale.appointment && stale.requestedBy?.user) {
          await notifyLearnerRequestExpired({
            appointmentId: stale.appointment.id,
            organizationId: stale.appointment.organizationId,
            learnerUserId: stale.requestedBy.user.id,
            learnerName: stale.requestedBy.user.name ?? "Learner",
            expertName:
              stale.consultationPlan?.expertProfile?.user?.name ?? "Expert",
            planTitle: stale.consultationPlan?.title ?? "Consultation",
            appointmentType: "CONSULTATION",
            startsAt: stale.appointment.occurrences?.[0]?.startsAt ?? null,
            reason: UNANSWERED_REQUEST_REASON,
          });
        }
        // Driven in this run whether or not the notice was delivered: the notifier
        // never throws. The committed marker is the refund retry sweep's either way.
        markers.push(...stagedForOne.markers);
      } catch (error) {
        if (
          !(error instanceof IllegalTransitionError) &&
          !(error instanceof ExpiredRefundMarkerRaceError) &&
          !(error instanceof ExpiredRefundPartialMarkerError)
        ) {
          // One row's failure is its own: the rows after it still run.
          run.failures.add("expire-pending-consultation", error, {
            consultationId: stale.id,
          });
          failed++;
          continue;
        }
        if (error instanceof ExpiredRefundPartialMarkerError) {
          if (!partialMarkerHoldSeen) {
            partialMarkerHoldSeen = true;
            errors.push(
              "Pending consultation expiry held by a partial refund marker",
            );
          }
        }
        skipped++;
      }
    }
    if (failed > 0) {
      errors.push(
        `Pending consultation expiry hit an error on ${failed} request(s)`,
      );
    }
    console.log(
      `✅ Expired ${expiredIds.length} PENDING consultations (${skipped} skipped)`,
    );
    console.log(`✅ Released ${slotsReleased} tentative slots from them`);
    const refunds = await driveExpiredRefunds(markers, run.pastDeadline);
    errors.push(...refunds.failureMsgs);

    return { expired: expiredIds.length, slotsReleased, ...refunds, errors };
  } catch (error) {
    const msg = `Failed to expire consultations: ${error}`;
    console.error(`❌ ${msg}`);
    errors.push(msg);
    return { expired: 0, slotsReleased: 0, issued: 0, failures: 0, errors };
  }
}

/**
 * Expire stale PENDING mentorships
 */
async function expirePendingMentorships(
  limits: StaleRequestRunLimits,
  run: SweepRun,
): Promise<{
  expired: number;
  issued: number;
  failures: number;
  errors: string[];
}> {
  const errors: string[] = [];
  const expirationDate = new Date(
    Date.now() - PENDING_EXPIRATION_DAYS * 24 * 60 * 60 * 1000,
  );

  try {
    // Find stale PENDING mentorships
    const staleMentorships = await prisma.mentorship.findMany({
      where: stalePendingMentorshipWhere(expirationDate),
      include: {
        requestedBy: {
          include: { user: { select: { email: true, name: true } } },
        },
        mentorshipPlan: {
          include: {
            expertProfile: {
              include: { user: { select: { email: true, name: true } } },
            },
          },
        },
      },
      // this arm is now one transaction per mentorship rather than a
      // single bulk statement, so it takes the same per-run cap and
      // oldest-first drain as every other cohort in this file.
      orderBy: { requestedAt: "asc" },
      take: limits.maxRequests,
    });
    warnIfCapped("mentorship", staleMentorships.length, limits);

    console.log(
      `Found ${staleMentorships.length} mentorships in PENDING for >${PENDING_EXPIRATION_DAYS} days`,
    );

    for (const mentorship of staleMentorships) {
      console.log(`\nExpiring mentorship ${mentorship.id}`);
      console.log(
        `   Requested by: ${mentorship.requestedBy.user.name || "Unknown"}`,
      );
      console.log(
        `   Expert: ${mentorship.mentorshipPlan.expertProfile.user.name || "Unknown"}`,
      );
      console.log(`   Requested at: ${mentorship.requestedAt.toISOString()}`);
    }

    // #1423 — the write used to re-run the 30-day predicate instead of naming
    // the rows the read returned, so the expired set and the refunded set were
    // different sets: a mentorship that crossed the cutoff between the read
    // and the write was expired here, left out of refundPaymentsForExpired
    // below, and never seen again (the next run reads PENDING only) — paid,
    // expired, silently unrefunded. It also bypassed
    // transitionMentorshipRequest, so no bookingStatusHistory row was
    // written for the expiry. Each row now moves through the CAS helper by id,
    // and only the ids the helper actually transitioned are refunded.
    const expiredIds: string[] = [];
    let skipped = 0;
    let failed = 0;
    for (const mentorship of staleMentorships) {
      if (run.pastDeadline()) break;
      try {
        await prisma.$transaction((tx) =>
          transitionMentorshipRequest(tx, {
            // The cutoff and the proposal guard are repeated here because both
            // must still hold at write time (doctrine rule 1).
            where: {
              id: mentorship.id,
              requestedAt: { lt: expirationDate },
              ...noLiveProposal(),
              NOT: HAS_SUCCEEDED_PAYMENT,
            },
            to: AppointmentStatus.EXPIRED,
            // Deliberate subset of REQUEST_ALLOWED_FROM.EXPIRED: this cohort
            // owns the PENDING cutoff only.
            fromIn: [AppointmentStatus.PENDING],
            actorUserId: null,
            reason: `Auto-expired: PENDING for more than ${PENDING_EXPIRATION_DAYS} days`,
          }),
        );
        expiredIds.push(mentorship.id);
      } catch (error) {
        if (!(error instanceof IllegalTransitionError)) {
          // One row's failure is its own: the rows after it still run.
          run.failures.add("expire-pending-mentorship", error, {
            mentorshipId: mentorship.id,
          });
          failed++;
          continue;
        }
        skipped++;
      }
    }
    if (failed > 0) {
      errors.push(
        `Pending mentorship expiry hit an error on ${failed} request(s)`,
      );
    }

    console.log(
      `✅ Expired ${expiredIds.length} PENDING mentorships` +
        (skipped > 0 ? ` (${skipped} moved on before the write)` : ""),
    );

    const refunds = await refundPaymentsForExpired(
      "pending-mentorship",
      expiredIds,
    );
    errors.push(...refunds.failureMsgs);

    return {
      expired: expiredIds.length,
      issued: refunds.issued,
      failures: refunds.failures,
      errors,
    };
  } catch (error) {
    const msg = `Failed to expire mentorships: ${error}`;
    console.error(`❌ ${msg}`);
    errors.push(msg);
    return { expired: 0, issued: 0, failures: 0, errors };
  }
}

/**
 * A mentorship session released for a reschedule and never re-placed within
 * the window goes back to the plan: the ghost hold is released, the
 * entitlement offers it again, plan-end settlement refunds it if it is never
 * placed, and both parties are told in the same commit as the release.
 */
const STALE_RESCHEDULED_HOURS = PENDING_EXPIRATION_DAYS * 24;
const STALE_RESCHEDULE_RETURN_REASON = "STALE_RESCHEDULE_RETURNED";

const STALE_RELEASE_PARTIES_SELECT = {
  id: true,
  organizationId: true,
  mentorship: {
    select: {
      id: true,
      requestedBy: { select: { user: { select: { id: true, name: true } } } },
      mentorshipPlan: {
        select: {
          title: true,
          expertProfile: {
            select: { user: { select: { id: true, name: true } } },
          },
        },
      },
    },
  },
} satisfies Prisma.AppointmentSelect;

async function releaseStaleRescheduledSlots(
  limits: StaleRequestRunLimits,
  run: SweepRun,
): Promise<{
  released: number;
  errors: string[];
}> {
  const errors: string[] = [];
  let released = 0;
  try {
    const cutoff = new Date(
      Date.now() - STALE_RESCHEDULED_HOURS * 60 * 60 * 1000,
    );
    const staleRescheduled = staleRescheduledHoldWhere(cutoff);
    // Bounded, oldest first, one transaction per plan; the CAS re-states the
    // cohort's guards.
    const stale = await prisma.appointmentOccurrence.findMany({
      where: staleRescheduledSlotWhere(cutoff),
      select: {
        id: true,
        appointmentId: true,
        startsAt: true,
        endsAt: true,
        expertProfileId: true,
      },
      orderBy: { updatedAt: "asc" },
      take: limits.maxSlotReleases,
    });
    const byAppointment = new Map<string, typeof stale>();
    for (const row of stale) {
      byAppointment.set(row.appointmentId, [
        ...(byAppointment.get(row.appointmentId) ?? []),
        row,
      ]);
    }
    for (const [appointmentId, rows] of byAppointment) {
      // A booking not reached keeps its RESCHEDULED rows for the next run.
      if (run.pastDeadline()) break;
      try {
        const committed = await prisma.$transaction(async (tx) => {
          const moved = await transitionOccurrenceCompletion(tx, {
            where: { id: { in: rows.map((r) => r.id) }, ...staleRescheduled },
            to: OccurrenceCompletionStatus.CANCELLED,
            data: { deletedAt: new Date() },
            fromIn: [OccurrenceCompletionStatus.RESCHEDULED],
            reason: STALE_RESCHEDULE_RETURN_REASON,
            allowZero: true,
          });
          if (moved === 0) return { moved, bells: [], emails: [] };
          // Only the rows this release moved free a window, each under its own host.
          const freed = await tx.appointmentOccurrence.findMany({
            where: {
              id: { in: rows.map((r) => r.id) },
              completionStatus: OccurrenceCompletionStatus.CANCELLED,
            },
            select: { id: true },
          });
          const freedIds = new Set(freed.map((r) => r.id));
          const byHost = new Map<string, typeof rows>();
          for (const row of rows) {
            if (!row.expertProfileId || !freedIds.has(row.id)) continue;
            byHost.set(row.expertProfileId, [
              ...(byHost.get(row.expertProfileId) ?? []),
              row,
            ]);
          }
          for (const [host, hostRows] of byHost) {
            await stageNoticesForFreedWindows(tx, host, hostRows);
          }
          const wrapper = await tx.appointment.findUnique({
            where: { id: appointmentId },
            select: STALE_RELEASE_PARTIES_SELECT,
          });
          const sub = wrapper?.mentorship;
          if (!sub) return { moved, bells: [], emails: [] };
          const expert = sub.mentorshipPlan.expertProfile.user;
          const learner = sub.requestedBy.user;
          const reason =
            "it was not rebooked within 30 days, so it went back to the plan to be booked again";
          const dashboardUrl = appointmentItemHref(appointmentId);
          const firstStart = rows[0].startsAt;
          const zones = await resolveRecipientTimezones(
            [expert.id, learner.id],
            tx,
          );
          const bells = [];
          for (const userId of [expert.id, learner.id]) {
            bells.push(
              await stageBell(tx, {
                workflowId: NOVU_WORKFLOWS.APPOINTMENT_CANCELLED,
                recipients: [userId],
                payload: {
                  appointmentId,
                  appointmentType: "mentorship session",
                  planTitle: sub.mentorshipPlan.title,
                  expertName: expert.name ?? "Expert",
                  learnerName: learner.name ?? "Client",
                  cancelledBy: "Familiarise",
                  reason,
                  dateTime: formatNotificationDateTime(
                    firstStart,
                    zones.get(userId) ?? DEFAULT_NOTIFICATION_TIMEZONE,
                  ),
                  dashboardUrl,
                },
                dedupeKey: `stale-resched:${appointmentId}:${rows[0].id}:${userId}`,
              }),
            );
          }
          const emails = await stageAppointmentCancelledEmail(tx, {
            appointmentId,
            userIds: [expert.id, learner.id],
            attendeeUserIds: [learner.id],
            startsAt: firstStart,
            cancelledBy: "Familiarise",
            reason,
            dashboardUrl,
          });
          await recordSystemEvent({
            db: tx,
            category: "BOOKING",
            severity: "INFO",
            organizationId: wrapper.organizationId,
            message: `Released ${moved} stale rescheduled session(s) back to mentorship ${sub.id}`,
            context: { mentorshipId: sub.id, appointmentId, released: moved },
            correlationId: `stale-resched:${appointmentId}:${rows[0].id}`,
          });
          return { moved, bells, emails };
        }, SLOT_TRANSITION_TX_OPTIONS);
        released += committed.moved;
        await flushNotificationsAfter(
          {
            bells: committed.bells,
            emails: [
              { rows: committed.emails, emailType: "APPOINTMENT_CANCELLED" },
            ],
          },
          "expire-stale-requests.stale-reschedule",
        );
      } catch (error) {
        errors.push(
          `Failed to release stale rescheduled slots on ${appointmentId}: ${error}`,
        );
      }
    }
    console.log(
      `✅ Released ${released} stale RESCHEDULED tentative slots from APPROVED mentorships`,
    );
    return { released, errors };
  } catch (error) {
    const msg = `Failed to release stale rescheduled slots: ${error}`;
    console.error(`❌ ${msg}`);
    return { released, errors: [...errors, msg] };
  }
}

// N-P0-03 — what a learner notice names, read with the cohort so the
// notice can be staged after the CAS commits, as the PENDING arms already do.
const EXPIRY_NOTICE_SELECT = {
  id: true,
  appointment: {
    select: {
      id: true,
      organizationId: true,
      occurrences: {
        where: { deletedAt: null },
        orderBy: { startsAt: "asc" as const },
        take: 1,
        select: { startsAt: true },
      },
    },
  },
  requestedBy: { select: { user: { select: { id: true, name: true } } } },
} as const;
const EXPIRY_NOTICE_PLAN_SELECT = {
  select: {
    title: true,
    expertProfile: { select: { user: { select: { name: true } } } },
  },
} as const;

type ExpiryNoticeRow = {
  appointment: {
    id: string;
    organizationId: string | null;
    occurrences: { startsAt: Date }[];
  } | null;
  requestedBy: { user: { id: string; name: string | null } } | null;
};
type ExpiryNoticePlan = {
  title: string;
  expertProfile: { user: { name: string | null } } | null;
} | null;

function expiryNoticeFor(
  kind: "consultation" | "mentorship",
  row: ExpiryNoticeRow,
  plan: ExpiryNoticePlan,
  reason: string,
): RequestExpiredNotice | null {
  const learner = row.requestedBy?.user;
  if (!row.appointment || !learner) return null;
  return {
    appointmentId: row.appointment.id,
    organizationId: row.appointment.organizationId,
    learnerUserId: learner.id,
    learnerName: learner.name ?? "Learner",
    expertName: plan?.expertProfile?.user?.name ?? "Expert",
    planTitle:
      plan?.title ?? (kind === "consultation" ? "Consultation" : "Mentorship"),
    appointmentType: kind === "consultation" ? "CONSULTATION" : "MENTORSHIP",
    startsAt: row.appointment.occurrences[0]?.startsAt ?? null,
    reason,
  };
}

async function expireApprovedUnallocatedMentorships(
  limits: StaleRequestRunLimits,
  run: SweepRun,
): Promise<{
  expired: number;
  issued: number;
  failures: number;
  errors: string[];
}> {
  const errors: string[] = [];
  const cutoff = new Date(
    Date.now() - PENDING_EXPIRATION_DAYS * 24 * 60 * 60 * 1000,
  );

  try {
    const cohortWhere = approvedUnallocatedWhere(cutoff);

    const stale = await prisma.mentorship.findMany({
      where: {
        AND: [
          cohortWhere,
          {
            NOT: {
              appointment: {
                payments: { some: PARTIAL_REFUND_MARKER_PAYMENT },
              },
            },
          },
        ],
      },
      select: {
        ...EXPIRY_NOTICE_SELECT,
        mentorshipPlan: EXPIRY_NOTICE_PLAN_SELECT,
      },
      // Same per-run cap and oldest-first drain as the cohorts above, now that
      // this arm expires one mentorship per transaction.
      orderBy: { updatedAt: "asc" },
      take: limits.maxRequests,
    });
    const heldPartialMarker = await prisma.mentorship.findMany({
      where: {
        ...cohortWhere,
        appointment: {
          payments: { some: PARTIAL_REFUND_MARKER_PAYMENT },
        },
      },
      select: { id: true },
      take: 1,
    });
    let partialMarkerHoldSeen = heldPartialMarker.length > 0;
    warnIfCapped("mentorship", stale.length, limits);
    if (partialMarkerHoldSeen) {
      errors.push(
        "Approved-unallocated expiry held by a partial refund marker",
      );
    }

    if (stale.length === 0) {
      return { expired: 0, issued: 0, failures: 0, errors };
    }

    console.log(
      `Found ${stale.length} APPROVED mentorships never scheduled for >${PENDING_EXPIRATION_DAYS} days`,
    );

    // the bulk write bypassed transitionMentorshipRequest, so a
    // refunded expiry left no bookingStatusHistory row, and `result.count`
    // could fall short of `staleIds` while every read id was refunded anyway —
    // a refund against a mentorship this run never expired. Each row now
    // moves through the CAS helper, and the refund is handed exactly the ids
    // the helper transitioned.
    const expiredIds: string[] = [];
    const markers: RefundOwedMarker[] = [];
    let skipped = 0;
    let failed = 0;
    for (const mentorship of stale) {
      if (run.pastDeadline()) break;
      try {
        const stagedForOne = await withSerializableRetry(() =>
          prisma.$transaction(
            async (tx) => {
              await transitionMentorshipRequest(tx, {
                where: { id: mentorship.id, ...cohortWhere },
                to: AppointmentStatus.EXPIRED,
                // Deliberate subset of REQUEST_ALLOWED_FROM.EXPIRED: this cohort
                // is the abandoned-APPROVED shape only.
                fromIn: [AppointmentStatus.APPROVED],
                actorUserId: null,
                reason: `Auto-expired: APPROVED and never scheduled for more than ${PENDING_EXPIRATION_DAYS} days`,
              });
              return stageExpiredRefunds(
                tx,
                "approved-unallocated",
                mentorship.id,
              );
            },
            { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
          ),
        );
        expiredIds.push(mentorship.id);
        // N-P0-03 — after the commit: the learner learns why, and
        // that the refund below follows.
        const notice = expiryNoticeFor(
          "mentorship",
          mentorship,
          mentorship.mentorshipPlan,
          UNSCHEDULED_MENTORSHIP_REASON,
        );
        if (notice) await notifyLearnerRequestExpired(notice);
        // Driven in this run whether or not the notice was delivered: the notifier
        // never throws. The committed marker is the refund retry sweep's either way.
        markers.push(...stagedForOne);
      } catch (error) {
        if (
          !(error instanceof IllegalTransitionError) &&
          !(error instanceof ExpiredRefundMarkerRaceError) &&
          !(error instanceof ExpiredRefundPartialMarkerError)
        ) {
          // One row's failure is its own: the rows after it still run.
          run.failures.add("expire-approved-unallocated", error, {
            mentorshipId: mentorship.id,
          });
          failed++;
          continue;
        }
        if (error instanceof ExpiredRefundPartialMarkerError) {
          if (!partialMarkerHoldSeen) {
            partialMarkerHoldSeen = true;
            errors.push(
              "Approved-unallocated expiry held by a partial refund marker",
            );
          }
        }
        skipped++;
      }
    }
    if (failed > 0) {
      errors.push(
        `Approved-unallocated expiry hit an error on ${failed} subscription(s)`,
      );
    }

    console.log(
      `✅ Expired ${expiredIds.length} APPROVED-unallocated mentorships` +
        (skipped > 0 ? ` (${skipped} skipped)` : ""),
    );

    const refunds = await driveExpiredRefunds(markers, run.pastDeadline);
    errors.push(...refunds.failureMsgs);

    return {
      expired: expiredIds.length,
      issued: refunds.issued,
      failures: refunds.failures,
      errors,
    };
  } catch (error) {
    const msg = `Failed to expire APPROVED-unallocated mentorships: ${error}`;
    console.error(`❌ ${msg}`);
    errors.push(msg);
    return { expired: 0, issued: 0, failures: 0, errors };
  }
}

/** #1775 C-6 — both parties hear that the unscheduled plan is refunded in full. */
async function stageUnallocatedRefundBell(
  tx: Tx,
  row: {
    id: string;
    requestedBy: { user: { id: string; name: string | null } } | null;
    mentorshipPlan: {
      title: true extends boolean ? string : string;
      expertProfile: { user: { id: string } };
    };
    appointment: { organizationId: string | null } | null;
  },
) {
  const learnerId = row.requestedBy?.user.id;
  if (!learnerId) return { bell: null, emailArgs: null };
  const dashboardUrl = notificationHref(
    row.appointment?.organizationId,
    "appointments",
  );
  const bell = await stageBell(tx, {
    workflowId: NOVU_WORKFLOWS.MENTORSHIP_UNALLOCATED_REFUNDED,
    recipients: [learnerId, row.mentorshipPlan.expertProfile.user.id],
    payload: {
      planTitle: row.mentorshipPlan.title,
      learnerName: row.requestedBy?.user.name ?? "The buyer",
      dashboardUrl,
    },
    dedupeKey: `sub-unalloc:${row.id}`,
  });
  return {
    bell,
    emailArgs: {
      appointmentId: row.id,
      userIds: [learnerId, row.mentorshipPlan.expertProfile.user.id],
      attendeeUserIds: [learnerId],
      cancelledBy: "Familiarise",
      reason:
        "Mentorship was not scheduled within 48 hours of payment and is being refunded in full.",
      refundText: "A full refund is being processed.",
      refundUserIds: [learnerId],
      dashboardUrl,
    },
  };
}

const unallocatedRefundKey = (paymentId: string) => `sub-unalloc:${paymentId}`;

const UNALLOCATED_REFUND_REASON =
  "mentorship not scheduled within 48 h — automatic full refund";

const unallocatedMarker = (paymentId: string): RefundOwedMarker => ({
  paymentId,
  amountPaise: null,
  key: unallocatedRefundKey(paymentId),
  reason: UNALLOCATED_REFUND_REASON,
});

// Payment status remains SUCCEEDED after refund. Exclude settled obligations
// before the page cap, including zero-paise credit restorations under another key.
function unstampedUnallocatedRefundPredicate(): Prisma.Sql {
  return Prisma.sql`
    p."paymentStatus" = 'SUCCEEDED' AND p."deletedAt" IS NULL
    AND p."refundOwedKey" IS NULL
    AND NOT EXISTS (
      SELECT 1 FROM "Refund" spent
      WHERE spent."dedupeKey" = 'sub-unalloc:' || p.id
        AND spent.status IN ('SUCCEEDED', 'PENDING')
    )
    AND (
      (left(p."paymentIntent", 5) = 'free_' AND NOT EXISTS (
        SELECT 1 FROM "Refund" returned
        WHERE returned."paymentId" = p.id
          AND returned.status IN ('SUCCEEDED', 'PENDING')
      ))
      OR (left(p."paymentIntent", 5) <> 'free_'
        AND ${refundableBalancePaiseSql(Prisma.sql`p.id`, Prisma.sql`p."amountPaise"`)} > 0)
    )`;
}

async function stageUnallocatedRefunds(
  tx: Tx,
  paymentIds: readonly string[],
): Promise<RefundOwedMarker[]> {
  const markers = paymentIds.map(unallocatedMarker);
  const stamped = await stampRefundsOwed(tx, markers);
  if (stamped !== markers.length) {
    throw new Error(
      "Unallocated refund marker changed; expiry was rolled back",
    );
  }
  return markers;
}

/** Retained obligations remain visible even when retired or owned by another refund door. */
async function unallocatedObligationsRemain(
  mentorshipId?: string,
  db: PrismaLike = prisma,
): Promise<boolean> {
  const rows = await db.$queryRaw<{ id: string }[]>(Prisma.sql`
    SELECT p.id FROM "Payment" p
    JOIN "Appointment" a ON a.id = p."appointmentId"
    JOIN "Mentorship" s ON s.id = a."mentorshipId"
    WHERE ${retainedUnallocatedObligationWhere(mentorshipId)}
    LIMIT ${1}
  `);
  return rows.length > 0;
}

// Shared by the backlog check and the ticker's idle probe.
function retainedUnallocatedObligationWhere(mentorshipId?: string) {
  return Prisma.sql`s."status" = 'EXPIRED' AND p."paymentStatus" = 'SUCCEEDED'
      ${mentorshipId ? Prisma.sql`AND s.id = ${mentorshipId}` : Prisma.empty}
      AND p."deletedAt" IS NULL AND p."refundOwedKey" IS NOT NULL
      AND EXISTS (
        SELECT 1 FROM "BookingStatusHistory" h
        WHERE h."entityId" = s.id AND h.entity = 'MENTORSHIP'
          AND h.reason = 'UNALLOCATED_48H' AND h."toStatus" = 'EXPIRED'
      )`;
}

async function driveUnallocatedRefunds(
  markers: readonly RefundOwedMarker[],
  limit: number,
  pastDeadline: () => boolean,
) {
  const out = {
    issued: 0,
    failures: 0,
    failureMsgs: [] as string[],
    deferred: 0,
  };
  let driven = 0;
  for (const marker of markers) {
    if (driven >= limit || pastDeadline()) {
      out.deferred += 1;
      continue;
    }
    driven += 1;
    const outcome = await driveRefundOwed(marker);
    if (outcome.kind === "refunded") {
      out.issued += 1;
      if (outcome.refund.status === "PENDING") out.deferred += 1;
    } else if (outcome.kind === "failed") {
      out.failures += 1;
      out.failureMsgs.push(
        `Refund failed for payment ${marker.paymentId}: ${outcome.error}`,
      );
    } else if (
      outcome.kind === "blocked" ||
      (outcome.kind === "replayed" && outcome.refund.status === "PENDING")
    ) {
      out.deferred += 1;
    }
  }
  return out;
}

/** #1775 C-3 — the 48 h cohort, re-stated in the CAS WHERE (#1423). */
function unallocatedCohortWhere(nowMs = Date.now()) {
  const cutoff = new Date(nowMs - PAID_UNALLOCATED_HOURS * 60 * 60 * 1000);
  return {
    // Narrowest guard last, and every one of them rides the CAS WHERE as well
    // as this read: a booking whose slot was released between the two matches
    // zero rows and is left for the reschedule machine.
    AND: [
      NO_LIVE_SESSION,
      noLiveProposal(),
      paidCapturedBefore(cutoff),
      NO_UNPLACED_SLOT,
    ],
  } satisfies Prisma.MentorshipWhereInput;
}

const UNALLOCATED_SELECT = {
  ...EXPIRY_NOTICE_SELECT,
  mentorshipPlan: {
    select: {
      title: true,
      expertProfile: {
        select: { id: true, user: { select: { id: true, name: true } } },
      },
    },
  },
} satisfies Prisma.MentorshipSelect;

class UnallocatedPaymentCapacityError extends Error {
  constructor(
    readonly kind: "envelope" | "allowance",
    mentorshipId: string,
    limit: number,
  ) {
    super(
      kind === "envelope"
        ? `Unallocated mentorship ${mentorshipId} exceeds the payment envelope (${limit}); expiry held`
        : `Unallocated mentorship ${mentorshipId} needs a fresh payment allowance`,
    );
  }
}

/** The CAS, refund markers and bell commit together; null when the cohort CAS loses. */
async function expireOneUnallocated(
  mentorship: Prisma.MentorshipGetPayload<{
    select: typeof UNALLOCATED_SELECT;
  }>,
  cohort: ReturnType<typeof unallocatedCohortWhere>,
  paymentLimit: number,
  pastDeadline: () => boolean,
  remainingPaymentAllowance = paymentLimit,
): Promise<RefundOwedMarker[] | null> {
  try {
    const staged = await withSerializableRetry(async () => {
      if (pastDeadline()) return null;
      return prisma.$transaction(
        async (tx) => {
          await transitionMentorshipRequest(tx, {
            where: { id: mentorship.id, ...cohort },
            to: AppointmentStatus.EXPIRED,
            fromIn: [AppointmentStatus.PENDING],
            actorUserId: null,
            reason: "UNALLOCATED_48H",
          });
          const due = await tx.$queryRaw<{ id: string }[]>(Prisma.sql`
        SELECT p.id FROM "Payment" p
        JOIN "Appointment" a ON a.id = p."appointmentId"
        WHERE a."mentorshipId" = ${mentorship.id}
          AND ${unstampedUnallocatedRefundPredicate()}
        ORDER BY p."createdAt" ASC, p.id ASC
        LIMIT ${paymentLimit + 1}
      `);
          if (due.length > paymentLimit) {
            throw new UnallocatedPaymentCapacityError(
              "envelope",
              mentorship.id,
              paymentLimit,
            );
          }
          if (due.length > remainingPaymentAllowance) {
            throw new UnallocatedPaymentCapacityError(
              "allowance",
              mentorship.id,
              remainingPaymentAllowance,
            );
          }
          const markers = await stageUnallocatedRefunds(
            tx,
            due.map((row) => row.id),
          );
          const notice = await stageUnallocatedRefundBell(tx, mentorship);
          return { ...notice, markers };
        },
        { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
      );
    });
    if (!staged) return null;
    const emailRows = staged?.emailArgs
      ? await stageAppointmentCancelledEmail(prisma, staged.emailArgs).catch(
          (err) => {
            console.error(
              "[expire-stale-requests] unallocated cancellation email stage failed:",
              err,
            );
            return [];
          },
        )
      : [];
    await flushNotificationsAfter(
      {
        bells: [staged?.bell],
        emails: [
          {
            rows: emailRows,
            emailType: "APPOINTMENT_CANCELLED",
          },
        ],
      },
      "expire-stale-requests.unallocated",
    );
    return staged.markers;
  } catch (error) {
    if (!(error instanceof IllegalTransitionError)) throw error;
    return null;
  }
}

/**
 * #1771 K-6 — the 48 h arm for ONE plan, from the ops console: the same
 * cohort CAS, bell and keyed refund, under the sweep's own lock. A plan that
 * already expired UNALLOCATED_48H only retries its refund.
 */
export async function expireUnallocatedPaidMentorshipForOne(
  mentorshipId: string,
): Promise<{
  expired: boolean;
  issued: number;
  failures: number;
  errors: string[];
  hasMore: boolean;
}> {
  return withCronLock(
    "expire-stale-requests",
    { failMode: "closed" },
    async ({ signal }) => {
      const pastDeadline = untilAborted(startDeadline(), signal);
      const cohort = unallocatedCohortWhere();
      const row = await prisma.mentorship.findFirst({
        where: {
          id: mentorshipId,
          status: AppointmentStatus.PENDING,
          ...cohort,
        },
        select: UNALLOCATED_SELECT,
      });
      const markers = row
        ? await expireOneUnallocated(
            row,
            cohort,
            DEFAULT_RUN_LIMITS.maxRequests,
            pastDeadline,
          )
        : null;
      const persisted = pastDeadline()
        ? []
        : await prisma.payment.findMany({
            where: {
              appointment: {
                mentorshipId,
                mentorship: { status: AppointmentStatus.EXPIRED },
                statusHistory: {
                  some: {
                    entity: "MENTORSHIP",
                    entityId: mentorshipId,
                    reason: "UNALLOCATED_48H",
                    toStatus: AppointmentStatus.EXPIRED,
                  },
                },
              },
              paymentStatus: PaymentStatus.SUCCEEDED,
              deletedAt: null,
              refundOwedKey: { startsWith: "sub-unalloc:" },
              refundOwedAttempts: { lt: MAX_REFUND_OWED_ATTEMPTS },
            },
            orderBy: [{ refundOwedAt: "asc" }, { id: "asc" }],
            take: DEFAULT_RUN_LIMITS.maxRequests + 1,
            select: REFUND_OWED_SELECT,
          });
      const persistedMarkers = persisted
        .slice(0, DEFAULT_RUN_LIMITS.maxRequests)
        .flatMap((payment) =>
          payment.refundOwedKey === unallocatedRefundKey(payment.id)
            ? (markerFromRow(payment) ?? [])
            : [],
        );
      const refunds = await driveUnallocatedRefunds(
        persistedMarkers,
        DEFAULT_RUN_LIMITS.maxRequests,
        pastDeadline,
      );
      return {
        expired: markers !== null,
        issued: refunds.issued,
        failures: refunds.failures,
        errors: refunds.failureMsgs,
        hasMore:
          refunds.deferred > 0 ||
          refunds.failures > 0 ||
          persisted.length > DEFAULT_RUN_LIMITS.maxRequests ||
          pastDeadline() ||
          (await unallocatedObligationsRemain(mentorshipId)),
      };
    },
  );
}

async function stageFreshUnallocatedRefunds(
  limits: StaleRequestRunLimits,
  cohort: ReturnType<typeof unallocatedCohortWhere>,
  pastDeadline: () => boolean,
) {
  const stale = await prisma.mentorship.findMany({
    where: pendingUnallocatedWhere(cohort),
    select: UNALLOCATED_SELECT,
    orderBy: [{ requestedAt: "asc" }, { id: "asc" }],
    take: limits.maxRequests + 1,
  });
  const markers: RefundOwedMarker[] = [];
  const errors: string[] = [];
  const out = {
    expired: 0,
    markers,
    errors,
    hasMore: stale.length > limits.maxRequests,
  };
  let remainingPayments = limits.maxRequests;
  for (const mentorship of stale.slice(0, limits.maxRequests)) {
    if (pastDeadline() || remainingPayments === 0) {
      out.hasMore = true;
      break;
    }
    try {
      const stamped = await expireOneUnallocated(
        mentorship,
        cohort,
        limits.maxRequests,
        pastDeadline,
        remainingPayments,
      );
      if (stamped !== null) {
        out.expired += 1;
        remainingPayments -= stamped.length;
        out.markers.push(...stamped);
      }
    } catch (error) {
      out.hasMore = true;
      if (
        error instanceof UnallocatedPaymentCapacityError &&
        error.kind === "allowance"
      )
        break;
      out.errors.push(
        `Failed to expire unallocated mentorship ${mentorship.id}: ${error}`,
      );
    }
  }
  return out;
}

/** Current expiry staging shares admission with sequential refund delivery. */
async function expireUnallocatedPaidMentorships(
  limits: StaleRequestRunLimits,
  pastDeadline: () => boolean,
) {
  const out = {
    expired: 0,
    issued: 0,
    failures: 0,
    errors: [] as string[],
    hasMore: false,
    deferred: 0,
  };
  // The run's deadline, shared by current expiries and inline drives: an
  // admission deadline, not cancellation of work in flight.
  const cohort = unallocatedCohortWhere();
  const markers: RefundOwedMarker[] = [];
  try {
    if (pastDeadline()) {
      out.hasMore = true;
    } else {
      const fresh = await stageFreshUnallocatedRefunds(
        limits,
        cohort,
        pastDeadline,
      );
      out.expired += fresh.expired;
      out.hasMore ||= fresh.hasMore;
      out.errors.push(...fresh.errors);
      markers.push(...fresh.markers);
    }
  } catch (error) {
    out.errors.push(`Failed to stage unallocated refunds: ${error}`);
    out.hasMore = true;
  }
  const refunds = await driveUnallocatedRefunds(
    markers,
    limits.maxRequests,
    pastDeadline,
  );
  out.issued = refunds.issued;
  out.failures = refunds.failures;
  out.deferred = refunds.deferred;
  out.errors.push(...refunds.failureMsgs);
  out.hasMore ||=
    refunds.deferred > 0 || refunds.failures > 0 || pastDeadline();
  if (!out.hasMore) {
    try {
      out.hasMore = await unallocatedObligationsRemain();
    } catch (error) {
      out.errors.push(`Failed to check unallocated refund backlog: ${error}`);
      out.hasMore = true;
    }
  }
  return out;
}

/**
 * #1775 C-4 — the nudge stages, in hours since the plan's capture
 * (`capturedAt ?? createdAt`), inside the 48 h allocate-or-refund window. A
 * row gets the latest stage it has reached and nothing earlier, so a sweep
 * that missed hour 12 sends hour 24 once, not both.
 */
export const MENTORSHIP_NUDGE_HOURS = [12, 24, 36] as const;
export type MentorshipNudgeStage = (typeof MENTORSHIP_NUDGE_HOURS)[number];

export function nudgeStageFor(ageMs: number): MentorshipNudgeStage | null {
  const hours = ageMs / (60 * 60 * 1000);
  let stage: MentorshipNudgeStage | null = null;
  for (const hour of MENTORSHIP_NUDGE_HOURS) {
    if (hours >= hour) stage = hour;
  }
  return stage;
}

/** The outbox key for one mentorship's stage; the guard and the trigger share it. */
export function mentorshipNudgeDedupeKey(
  mentorshipId: string,
  stage: MentorshipNudgeStage,
): string {
  return `mentorship-unscheduled:${mentorshipId}:h${stage}`;
}

/**
 * Nudge the expert of a paid mentorship that still has no session
 * times. State in Postgres is the queue: the NotificationOutbox row the bell
 * stages is the claim, keyed on the stage, so a re-run finds it and skips;
 * the email follows the bell and rides its own outbox. Nothing here writes
 * the mentorship, so `updatedAt` stays the stable "since payment" clock.
 */
async function nudgeUnscheduledMentorships(
  limits: StaleRequestRunLimits,
  signal: AbortSignal,
): Promise<{
  nudged: number;
  errors: string[];
}> {
  const errors: string[] = [];
  const firstStageCutoff = new Date(
    Date.now() - MENTORSHIP_NUDGE_HOURS[0] * 60 * 60 * 1000,
  );

  try {
    const waiting = await prisma.mentorship.findMany({
      where: unscheduledPaidPlanWhere(firstStageCutoff),
      select: {
        id: true,
        requestedBy: { select: { user: { select: { name: true } } } },
        mentorshipPlan: {
          select: {
            title: true,
            expertProfile: {
              select: { id: true, user: { select: { id: true } } },
            },
          },
        },
        appointment: {
          select: {
            id: true,
            organizationId: true,
            payments: {
              where: {
                paymentStatus: PaymentStatus.SUCCEEDED,
                deletedAt: null,
              },
              orderBy: { createdAt: "asc" },
              take: 1,
              select: { capturedAt: true, createdAt: true },
            },
          },
        },
      },
      orderBy: { requestedAt: "asc" },
      take: limits.maxRequests,
    });

    const candidates = waiting.flatMap((sub) => {
      const paid = sub.appointment?.payments[0];
      if (!paid) return [];
      const capturedAt = paid.capturedAt ?? paid.createdAt;
      const stage = nudgeStageFor(Date.now() - capturedAt.getTime());
      if (!stage || !sub.appointment) return [];
      const expertUserId = sub.mentorshipPlan.expertProfile.user.id;
      const dedupeKey = mentorshipNudgeDedupeKey(sub.id, stage);
      const refundAt = new Date(
        capturedAt.getTime() + PAID_UNALLOCATED_HOURS * HOUR_MS,
      );
      return [
        {
          sub,
          stage,
          refundAt,
          expertUserId,
          dedupeKey,
          transactionId: deriveTransactionId(
            NOVU_WORKFLOWS.NEW_BOOKING_REQUEST,
            [expertUserId],
            {},
            dedupeKey,
          ),
        },
      ];
    });
    if (candidates.length === 0) return { nudged: 0, errors };

    // Two outboxes, two guards: the bell's NotificationOutbox row and the
    // email's EmailOutbox row, so one arm's lapse never silences the other.
    const [bellStaged, emailStaged] = await Promise.all([
      prisma.notificationOutbox
        .findMany({
          where: {
            transactionId: { in: candidates.map((c) => c.transactionId) },
          },
          select: { transactionId: true },
        })
        .then((rows) => new Set(rows.map((row) => row.transactionId))),
      prisma.emailOutbox
        .findMany({
          where: {
            emailType: MENTORSHIP_UNSCHEDULED_NUDGE_EMAIL_TYPE,
            entityRef: {
              in: candidates.map((c) =>
                unscheduledNudgeEntityRef(c.sub.id, c.stage),
              ),
            },
          },
          select: { entityRef: true },
        })
        .then((rows) => new Set(rows.map((row) => row.entityRef))),
    ]);

    let nudged = 0;
    let renderFailures = 0;
    let bellFailures = 0;
    for (const {
      sub,
      stage,
      refundAt,
      expertUserId,
      dedupeKey,
      transactionId,
    } of candidates) {
      // A lost lease starts no further candidate; the one in hand finishes.
      if (signal.aborted) break;
      const bellDone = bellStaged.has(transactionId);
      const emailDone = emailStaged.has(
        unscheduledNudgeEntityRef(sub.id, stage),
      );
      if (bellDone && emailDone) continue;
      const appointment = sub.appointment;
      if (!appointment) continue;
      try {
        const learnerName = sub.requestedBy.user.name ?? "A learner";
        const planTitle = sub.mentorshipPlan.title;
        const timingsUrl = `${getAppUrl()}/dashboard/expert/${sub.mentorshipPlan.expertProfile.id}/appointments/${appointment.id}/timings`;
        if (!bellDone) {
          // On a transaction, so a write failure throws here instead of reporting per plan.
          const bell = await stageBellQuietly((tx) =>
            notifyUnscheduledMentorshipNudge(
              expertUserId,
              {
                ...notificationScope(appointment.organizationId),
                learnerName,
                planTitle,
                appointmentType: "MENTORSHIP",
                dashboardUrl: timingsUrl,
                nudgeHours: stage,
                refundAt: refundAt.toISOString(),
              },
              dedupeKey,
              { tx, deferAttempt: true },
            ),
          );
          if (!bell) bellFailures += 1;
        }
        if (!emailDone) {
          // Staged under its claim; the email relay sends it.
          const mailed = await stageUnscheduledMentorshipNudgeEmail({
            mentorshipId: sub.id,
            expertUserId,
            learnerName,
            planTitle,
            nudgeHours: stage,
            refundAt,
            timingsUrl,
          });
          renderFailures += mailed.renderFailures;
        }
        nudged += 1;
      } catch (error) {
        const msg = `Nudge failed for mentorship ${sub.id} (hour ${stage}): ${error}`;
        console.error(`❌ ${msg}`);
        errors.push(msg);
      }
    }
    // Reported once per run, never per plan.
    if (bellFailures > 0) {
      errors.push(
        `${bellFailures} unscheduled-plan nudge bell(s) failed to stage; retried next run`,
      );
    }
    if (renderFailures > 0) {
      errors.push(
        `${renderFailures} unscheduled-plan nudge email(s) failed to render; retried next run`,
      );
    }
    console.log(`✅ Sent ${nudged} unscheduled-subscription nudges`);
    return { nudged, errors };
  } catch (error) {
    const msg = `Failed to nudge unscheduled mentorships: ${error}`;
    console.error(`❌ ${msg}`);
    errors.push(msg);
    return { nudged: 0, errors };
  }
}

/** Stages a deadline bell on its own transaction; false when the write failed, which the arm counts. */
async function stageBellQuietly(
  stage: (tx: Tx) => Promise<unknown>,
): Promise<boolean> {
  try {
    await prisma.$transaction((tx) => stage(tx));
    return true;
  } catch {
    return false;
  }
}

/** The expert hears about an unanswered request this many hours before it lapses. */
export const REQUEST_EXPIRY_ALERT_HOURS = 6;

/** The expiry arm's cohort as it will stand within the alert window: lapsing, not yet lapsed. */
function expiringPendingConsultationWhere(now: Date) {
  const lapsesBefore = new Date(
    now.getTime() - PENDING_CONSULTATION_EXPIRATION_HOURS * HOUR_MS,
  );
  const alertBefore = new Date(
    lapsesBefore.getTime() + REQUEST_EXPIRY_ALERT_HOURS * HOUR_MS,
  );
  return {
    ...stalePendingConsultationWhere(alertBefore),
    requestedAt: { gte: lapsesBefore, lt: alertBefore },
  } satisfies Prisma.ConsultationWhereInput;
}

/** The outbox key of one request's lapse alert; the guard and the trigger share it. */
export function requestExpiringDedupeKey(consultationId: string): string {
  return `request-expiring:${consultationId}`;
}

/** Alerts the expert once, by the outbox claims, about a request lapsing within the window; follows their switches. */
async function alertExpiringRequests(
  limits: StaleRequestRunLimits,
  signal: AbortSignal,
  now: Date = new Date(),
): Promise<{ alerted: number; errors: string[] }> {
  const errors: string[] = [];
  try {
    const expiring = await prisma.consultation.findMany({
      where: expiringPendingConsultationWhere(now),
      select: {
        id: true,
        requestedAt: true,
        requestedBy: { select: { user: { select: { name: true } } } },
        consultationPlan: {
          select: {
            title: true,
            expertProfile: {
              select: { id: true, user: { select: { id: true } } },
            },
          },
        },
        appointment: { select: { organizationId: true } },
      },
      orderBy: { requestedAt: "asc" },
      take: limits.maxRequests,
    });
    const candidates = expiring.flatMap((c) => {
      const expiresAt = new Date(
        c.requestedAt.getTime() +
          PENDING_CONSULTATION_EXPIRATION_HOURS * HOUR_MS,
      );
      const expertUserId = c.consultationPlan.expertProfile.user.id;
      const dedupeKey = requestExpiringDedupeKey(c.id);
      return [
        {
          c,
          expiresAt,
          expertUserId,
          dedupeKey,
          transactionId: deriveTransactionId(
            NOVU_WORKFLOWS.NEW_BOOKING_REQUEST,
            [expertUserId],
            {},
            dedupeKey,
          ),
        },
      ];
    });
    if (candidates.length === 0) return { alerted: 0, errors };

    const [bellStaged, emailStaged] = await Promise.all([
      prisma.notificationOutbox
        .findMany({
          where: {
            transactionId: { in: candidates.map((x) => x.transactionId) },
          },
          select: { transactionId: true },
        })
        .then((rows) => new Set(rows.map((row) => row.transactionId))),
      prisma.emailOutbox
        .findMany({
          where: {
            emailType: REQUEST_EXPIRING_EMAIL_TYPE,
            entityRef: {
              in: candidates.map((x) => requestExpiringEntityRef(x.c.id)),
            },
          },
          select: { entityRef: true },
        })
        .then((rows) => new Set(rows.map((row) => row.entityRef))),
    ]);

    let alerted = 0;
    let renderFailures = 0;
    let bellFailures = 0;
    for (const x of candidates) {
      // A lost lease starts no further candidate; the one in hand finishes.
      if (signal.aborted) break;
      const bellDone = bellStaged.has(x.transactionId);
      const emailDone = emailStaged.has(requestExpiringEntityRef(x.c.id));
      if (bellDone && emailDone) continue;
      try {
        const learnerName = x.c.requestedBy.user.name ?? "A learner";
        const planTitle = x.c.consultationPlan.title;
        const reviewUrl = notificationHref(
          x.c.appointment?.organizationId,
          "requests",
        );
        if (!bellDone) {
          // On a transaction, so a write failure throws here instead of reporting per request.
          const bell = await stageBellQuietly((tx) =>
            notifyRequestExpiringSoon(
              x.expertUserId,
              {
                ...notificationScope(x.c.appointment?.organizationId),
                learnerName,
                planTitle,
                appointmentType: "CONSULTATION",
                dashboardUrl: reviewUrl,
                expiresAt: x.expiresAt.toISOString(),
              },
              x.dedupeKey,
              { tx, deferAttempt: true },
            ),
          );
          if (!bell) bellFailures += 1;
        }
        if (!emailDone) {
          // Staged under its claim; the email relay sends it.
          const mailed = await stageRequestExpiringEmail({
            consultationId: x.c.id,
            expertUserId: x.expertUserId,
            learnerName,
            planTitle,
            expiresAt: x.expiresAt,
            reviewUrl,
          });
          renderFailures += mailed.renderFailures;
        }
        alerted += 1;
      } catch (error) {
        const msg = `Expiry alert failed for consultation ${x.c.id}: ${scrubStringValue(String(error))}`;
        console.error(`❌ ${msg}`);
        errors.push(msg);
      }
    }
    // Reported once per run, never per request.
    if (bellFailures > 0) {
      errors.push(
        `${bellFailures} request-expiring bell(s) failed to stage; retried next run`,
      );
    }
    if (renderFailures > 0) {
      errors.push(
        `${renderFailures} request-expiring email(s) failed to render; retried next run`,
      );
    }
    console.log(`✅ Sent ${alerted} request-expiring alerts`);
    return { alerted, errors };
  } catch (error) {
    const msg = `Failed to alert expiring requests: ${scrubStringValue(String(error))}`;
    console.error(`❌ ${msg}`);
    errors.push(msg);
    return { alerted: 0, errors };
  }
}

function warnIfCapped(
  kind: "consultation" | "mentorship",
  read: number,
  limits: StaleRequestRunLimits,
) {
  if (read < limits.maxRequests) return;
  console.warn(
    JSON.stringify({
      event: "expire_payment_pending_capped",
      kind,
      cap: limits.maxRequests,
      note: "backlog exceeds one run; the next scheduled run continues",
      timestamp: new Date().toISOString(),
    }),
  );
}

/**
 * Expire requests stuck in APPROVED_PENDING_PAYMENT.
 *
 * This was the counter-example to doctrine rule 1 rather than the pattern: a
 * bare bulk `updateMany` with neither the CAS from-set nor the money
 * predicate, so a capture recovered by `reconcile-payment-status` between the
 * scan and the write — which flips the Payment to SUCCEEDED without touching
 * the request — expired a booking the buyer had paid for, with no audit row
 * to show for it. Each request now moves through its guarded helper in its
 * own transaction; a raced capture matches zero rows and is skipped.
 */
async function expirePaymentPendingRequests(
  limits: StaleRequestRunLimits,
  run: SweepRun,
): Promise<{
  consultationsExpired: number;
  mentorshipsExpired: number;
  errors: string[];
}> {
  const errors: string[] = [];
  const expirationDate = new Date(
    Date.now() - PAYMENT_PENDING_EXPIRATION_DAYS * 24 * 60 * 60 * 1000,
  );

  try {
    const staleConsultations = await prisma.consultation.findMany({
      take: limits.maxRequests,
      orderBy: { updatedAt: "asc" },
      where: unpaidLapsedConsultationWhere(expirationDate),
      select: {
        ...EXPIRY_NOTICE_SELECT,
        consultationPlan: EXPIRY_NOTICE_PLAN_SELECT,
      },
    });
    warnIfCapped("consultation", staleConsultations.length, limits);

    let consultationsExpired = 0;
    let consultationsSkipped = 0;
    let failed = 0;
    for (const consultation of staleConsultations) {
      if (run.pastDeadline()) break;
      try {
        // The per-row lapse is the shared core the expert's
        // Withdraw also calls; a lost CAS is `moved: 0`, never a throw.
        const { moved, holdNotices } = await prisma.$transaction(
          (tx) =>
            lapseApprovedRequest(tx, {
              kind: "consultation",
              id: consultation.id,
              reason: "PAYMENT_LAPSED",
              actorUserId: null,
              // Repeat the cohort read's age predicate inside the CAS WHERE: an
              // updatedAt touch between read and write must match zero rows.
              olderThan: expirationDate,
            }),
          SLOT_TRANSITION_TX_OPTIONS,
        );
        if (moved === 0) {
          consultationsSkipped += 1;
          continue;
        }
        consultationsExpired += 1;
        await flushBackupInterestNotices(holdNotices);
        // The fallback lapse notifies like the 24 h sweep.
        const notice = expiryNoticeFor(
          "consultation",
          consultation,
          consultation.consultationPlan,
          PAY_LINK_LAPSED_REASON,
        );
        if (notice) await notifyLearnerRequestExpired(notice);
      } catch (error) {
        // One row's failure is its own: the rows after it still run.
        run.failures.add("expire-payment-pending-consultation", error, {
          consultationId: consultation.id,
        });
        failed++;
      }
    }

    console.log(
      `✅ Expired ${consultationsExpired} consultations awaiting payment` +
        (consultationsSkipped > 0
          ? ` (${consultationsSkipped} skipped — paid or moved on since the read)`
          : ""),
    );

    const staleMentorships = await prisma.mentorship.findMany({
      take: limits.maxRequests,
      orderBy: { updatedAt: "asc" },
      where: unpaidLapsedMentorshipWhere(expirationDate),
      select: {
        ...EXPIRY_NOTICE_SELECT,
        mentorshipPlan: EXPIRY_NOTICE_PLAN_SELECT,
      },
    });
    warnIfCapped("mentorship", staleMentorships.length, limits);

    let mentorshipsExpired = 0;
    let mentorshipsSkipped = 0;
    for (const mentorship of staleMentorships) {
      if (run.pastDeadline()) break;
      try {
        const { moved, holdNotices } = await prisma.$transaction(
          (tx) =>
            lapseApprovedRequest(tx, {
              kind: "mentorship",
              id: mentorship.id,
              reason: "PAYMENT_LAPSED",
              actorUserId: null,
              // Repeat the cohort read's age predicate inside the CAS WHERE: an
              // updatedAt touch between read and write must match zero rows.
              olderThan: expirationDate,
            }),
          SLOT_TRANSITION_TX_OPTIONS,
        );
        if (moved === 0) {
          mentorshipsSkipped += 1;
          continue;
        }
        mentorshipsExpired += 1;
        await flushBackupInterestNotices(holdNotices);
        const notice = expiryNoticeFor(
          "mentorship",
          mentorship,
          mentorship.mentorshipPlan,
          PAY_LINK_LAPSED_REASON,
        );
        if (notice) await notifyLearnerRequestExpired(notice);
      } catch (error) {
        // One row's failure is its own: the rows after it still run.
        run.failures.add("expire-payment-pending-mentorship", error, {
          mentorshipId: mentorship.id,
        });
        failed++;
      }
    }
    if (failed > 0) {
      errors.push(
        `Payment-pending expiry hit an error on ${failed} request(s)`,
      );
    }

    console.log(
      `✅ Expired ${mentorshipsExpired} mentorships awaiting payment` +
        (mentorshipsSkipped > 0
          ? ` (${mentorshipsSkipped} skipped — paid or moved on since the read)`
          : ""),
    );

    return {
      consultationsExpired,
      mentorshipsExpired,
      errors,
    };
  } catch (error) {
    const msg = `Failed to expire payment pending requests: ${error}`;
    console.error(`❌ ${msg}`);
    errors.push(msg);
    return { consultationsExpired: 0, mentorshipsExpired: 0, errors };
  }
}

/**
 * Main function to expire all stale requests
 */
// #476 — locked at the core so every entry (GH Actions / HTTP) shares one
// mutual exclusion. #1341 — fail-closed: this sweep refunds SUCCEEDED
// payments through the refund front door, so an unlocked double-run risks a
// double refund; a missed run pages instead.
export async function expireStaleRequests(opts?: {
  limits?: Partial<StaleRequestRunLimits>;
  /** When the request began (ms epoch); defaults to this call. */
  startedAt?: number;
}): Promise<ExpireStaleRequestsResult> {
  const limits: StaleRequestRunLimits = {
    maxRequests: Math.min(
      MAX_REQUESTS_PER_RUN,
      Math.max(
        1,
        Math.floor(opts?.limits?.maxRequests ?? DEFAULT_RUN_LIMITS.maxRequests),
      ),
    ),
    maxSlotReleases:
      opts?.limits?.maxSlotReleases ?? DEFAULT_RUN_LIMITS.maxSlotReleases,
  };
  const startedAt = opts?.startedAt ?? Date.now();
  const pastDeadline = startDeadline(startedAt);
  return withCronLock(
    "expire-stale-requests",
    { failMode: "closed" },
    ({ signal }) =>
      expireStaleRequestsUnlocked(
        limits,
        untilAborted(pastDeadline, signal),
        signal,
        startedAt,
      ),
  );
}

async function expireStaleRequestsUnlocked(
  limits: StaleRequestRunLimits,
  pastDeadline: () => boolean,
  signal: AbortSignal,
  startedAt: number,
): Promise<ExpireStaleRequestsResult> {
  const allErrors: string[] = [];
  const failures = createRunFailureReporter("bookings");
  const runOf = (arm: keyof typeof ARM_STOPS_AT): SweepRun => ({
    pastDeadline: untilAborted(
      startDeadlineShare(ARM_STOPS_AT[arm], startedAt),
      signal,
    ),
    failures,
  });
  // An arm that has not started when the run's deadline passes waits for the next run.
  const startArm = <T>(arm: () => Promise<T>, notStarted: T): Promise<T> =>
    pastDeadline() ? Promise.resolve(notStarted) : arm();
  const NONE_EXPIRED = { expired: 0, issued: 0, failures: 0, errors: [] };

  console.log("🕐 Starting stale request expiration...");
  console.log(
    `   Per-arm cap: ${limits.maxRequests} request(s), ${limits.maxSlotReleases} slot release(s)`,
  );
  console.log(
    `   Consultation PENDING expiration threshold: ${PENDING_CONSULTATION_EXPIRATION_HOURS}h`,
    `   Mentorship PENDING expiration threshold: ${PENDING_EXPIRATION_DAYS} days`,
  );
  console.log(
    `   APPROVED_PENDING_PAYMENT expiration: ${PAYMENT_PENDING_EXPIRATION_DAYS} days`,
  );

  // Expire PENDING consultations
  const consultationResult = await startArm(
    () => expirePendingConsultations(limits, runOf("pendingConsultations")),
    { ...NONE_EXPIRED, slotsReleased: 0 },
  );
  allErrors.push(...consultationResult.errors);

  // Tell the expert once about a request lapsing within six hours.
  const expiryAlerts = await startArm(
    () => alertExpiringRequests(limits, signal),
    {
      alerted: 0,
      errors: [],
    },
  );
  allErrors.push(...expiryAlerts.errors);

  // Paid consultations parked after a failed restore and never re-placed.
  const parkedResult = await startArm(
    () =>
      cancelAgedParkedConsultations({
        maxRows: limits.maxRequests,
        pastDeadline: runOf("parkedConsultations").pastDeadline,
      }),
    { cancelled: 0, issued: 0, failures: 0, errors: [] },
  );
  allErrors.push(...parkedResult.errors);

  // Expire PENDING mentorships
  const mentorshipResult = await startArm(
    () => expirePendingMentorships(limits, runOf("pendingMentorships")),
    NONE_EXPIRED,
  );
  allErrors.push(...mentorshipResult.errors);

  // Expire APPROVED-unallocated paid mentorships (PR 2c money fix)
  const approvedUnallocated = await startArm(
    () =>
      expireApprovedUnallocatedMentorships(
        limits,
        runOf("approvedUnallocated"),
      ),
    NONE_EXPIRED,
  );
  allErrors.push(...approvedUnallocated.errors);

  // paid plans the expert never allocated within 48 h.
  // Admits its own rows against its deadline and reports what it deferred.
  const paidUnallocated = await expireUnallocatedPaidMentorships(
    limits,
    runOf("paidUnallocated").pastDeadline,
  );
  allErrors.push(...paidUnallocated.errors);

  // nudge the expert before that 30-day refund ever fires.
  const nudges = await startArm(
    () => nudgeUnscheduledMentorships(limits, signal),
    {
      nudged: 0,
      errors: [],
    },
  );
  allErrors.push(...nudges.errors);

  // Every later plan week with sessions still to place: bell + email at +0/24/72 h.
  const weekNudges = await startArm(() => nudgeUnplacedPlanWeeks(limits), {
    nudged: 0,
    errors: [],
  });
  allErrors.push(...weekNudges.errors);

  // Stale tentative-RESCHEDULED holds on APPROVED mentorships go back to
  // the plan; the parent stays APPROVED and both parties are told.
  const staleRescheduledReleased = await startArm(
    () => releaseStaleRescheduledSlots(limits, runOf("staleReschedules")),
    { released: 0, errors: [] },
  );
  allErrors.push(...staleRescheduledReleased.errors);

  // Expire APPROVED_PENDING_PAYMENT requests
  const paymentPendingResult = await startArm(
    () => expirePaymentPendingRequests(limits, runOf("paymentPending")),
    { consultationsExpired: 0, mentorshipsExpired: 0, errors: [] },
  );
  allErrors.push(...paymentPendingResult.errors);

  // Interest rows that can no longer be booked expire; settled rows past retention go.
  const interestAt = new Date();
  const backupInterest = await startArm(
    () => expireBackupInterest(interestAt, limits.maxRequests),
    { expired: 0, purged: 0 },
  ).catch((error: unknown) => {
    allErrors.push(`Failed to expire backup interest: ${error}`);
    return { expired: 0, purged: 0 };
  });
  console.log(
    `   Backup interest expired/purged: ${backupInterest.expired}/${backupInterest.purged}`,
  );

  const eventWaitlist = await startArm(
    () => expireEventWaitlist(interestAt, limits.maxRequests),
    { expired: 0, purged: 0 },
  ).catch((error: unknown) => {
    allErrors.push(`Failed to expire the event waitlist: ${error}`);
    return { expired: 0, purged: 0 };
  });
  console.log(
    `   Event waitlist expired/purged: ${eventWaitlist.expired}/${eventWaitlist.purged}`,
  );

  const totalPaymentPending =
    paymentPendingResult.consultationsExpired +
    paymentPendingResult.mentorshipsExpired;

  // Summary
  console.log("\n📊 Stale Request Expiration Summary:");
  console.log(
    `   Consultations expired (PENDING >${PENDING_CONSULTATION_EXPIRATION_HOURS}h): ${consultationResult.expired}`,
  );
  console.log(
    `   Tentative slots released with them: ${consultationResult.slotsReleased}`,
  );
  console.log(`   Parked consultations cancelled: ${parkedResult.cancelled}`);
  console.log(`   Mentorships expired (PENDING): ${mentorshipResult.expired}`);
  console.log(
    `   APPROVED-unallocated expired: ${approvedUnallocated.expired}`,
  );
  console.log(
    `   Paid plans unallocated >${PAID_UNALLOCATED_HOURS}h expired: ${paidUnallocated.expired}`,
  );
  console.log(`   Unscheduled-subscription nudges sent: ${nudges.nudged}`);
  console.log(`   Request-expiring alerts sent: ${expiryAlerts.alerted}`);
  console.log(
    `   Refunds issued/failed: ${consultationResult.issued + parkedResult.issued + mentorshipResult.issued + approvedUnallocated.issued + paidUnallocated.issued}/${consultationResult.failures + parkedResult.failures + mentorshipResult.failures + approvedUnallocated.failures + paidUnallocated.failures}`,
  );
  console.log(`   Payment pending expired: ${totalPaymentPending}`);

  if (allErrors.length > 0) {
    console.log("\n⚠️ Errors encountered:");
    allErrors.forEach((e) => console.log(`   - ${e}`));
  }
  if (pastDeadline()) {
    console.log(
      "   Start deadline reached: rows not started wait for the next run",
    );
  }
  // One event per failing op for the whole run.
  failures.flush();

  return {
    success: allErrors.length === 0,
    consultationsExpired: consultationResult.expired,
    parkedConsultationsCancelled: parkedResult.cancelled,
    // both mentorship arms count here. The APPROVED-unallocated arm
    // used to be invisible in this field: the PENDING arm's bulk statement ran
    // unconditionally and its `count` was reported as the whole total, so the
    // summary never matched what the run actually expired.
    mentorshipsExpired:
      mentorshipResult.expired +
      approvedUnallocated.expired +
      paidUnallocated.expired,
    mentorshipNudgesSent: nudges.nudged,
    requestExpiryAlertsSent: expiryAlerts.alerted,
    paymentPendingExpired: totalPaymentPending,
    backupInterestExpired: backupInterest.expired,
    eventWaitlistExpired: eventWaitlist.expired,
    consultationSlotsReleased: consultationResult.slotsReleased,
    refundsIssued:
      consultationResult.issued +
      parkedResult.issued +
      mentorshipResult.issued +
      approvedUnallocated.issued +
      paidUnallocated.issued,
    refundFailures:
      consultationResult.failures +
      parkedResult.failures +
      mentorshipResult.failures +
      approvedUnallocated.failures +
      paidUnallocated.failures,
    errors: allErrors,
    unallocatedHasMore: paidUnallocated.hasMore,
    unallocatedRefundsDeferred: paidUnallocated.deferred,
    timestamp: new Date().toISOString(),
  };
}
