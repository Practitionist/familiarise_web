/**
 * The exit for a consultation parked after a reschedule whose restore could
 * not land: APPROVED, paid, every session released and none
 * re-placed, no proposal open. If nobody places a time within 7 days of the
 * park, or by 48 h after the released session's original start (whichever is
 * first), the booking is cancelled with a full refund.
 */
import {
  AppointmentStatus,
  CancellationReason,
  OccurrenceCompletionStatus,
  PaymentStatus,
  Prisma,
  RescheduleInitiatorRole,
} from "@prisma/client";

import prisma, { type PrismaLike } from "@/lib/prisma";
import { startDeadline } from "@/lib/cron/run-deadline";
import { withSerializableRetry } from "@/lib/db/serializable-retry";
import { IllegalTransitionError } from "@/lib/enterprise/transitions";
import {
  createRunFailureReporter,
  type RunFailureReporter,
} from "@/lib/observability/run-failures";
import {
  driveRefundOwed,
  type RefundOwedMarker,
} from "@/lib/payments/operations/refund-owed";
import {
  AppointmentBusyError,
  BookingLockUnavailableError,
  withAppointmentLock,
} from "@/utils/appointmentlock";
import { persistSeatRevocation } from "@/lib/stream/access-revocation";
import { recordExpertStrike } from "./expert-reliability";
import {
  PARK_ENDINGS,
  ParkedRefundHeldError,
  RELEASED_ROW,
  restoreFailedBefore,
  stampWholeRefunds,
  unplacedAfterMove,
} from "./parked-booking";
import { transitionParticipant } from "./participants";
import {
  attemptStagedRequestExpired,
  stageRequestEndedNotice,
  type StagedRequestExpiredNotice,
} from "./expiry-notices";
import { EMAIL_BUDGET_MS } from "@/lib/email";
import { SLOT_TRANSITION_TX_OPTIONS } from "./slot-release";
import {
  transitionConsultationRequest,
  transitionOccurrenceCompletion,
} from "./transitions";

const HOUR_MS = 3_600_000;

/** A park also ends this long after the released session's original start, if that is sooner than its 7 days. */
export const PARKED_CONSULTATION_PAST_START_HOURS = 48;
/** Cancellations one run may make, and its page size; rows that wait or fail are paged past. */
const PARKED_PER_RUN = 25;

const CANCELLABLE_PARKED: AppointmentStatus[] = [AppointmentStatus.APPROVED];

export const PARKED_CONSULTATION_REASON =
  "No new time was placed after this session was moved, so the booking was cancelled.";
const PARKED_REFUND_TEXT = "Your payment is being refunded in full.";

/**
 * The aged park, read by the cohort and repeated in the cancel's CAS WHERE:
 * paid, released and never re-placed, nothing open, and past either deadline.
 */
export function agedParkedConsultationWhere(
  now: Date,
): Prisma.ConsultationWhereInput {
  const startedBefore = new Date(
    now.getTime() - PARKED_CONSULTATION_PAST_START_HOURS * HOUR_MS,
  );
  return {
    status: { in: CANCELLABLE_PARKED },
    appointment: {
      payments: {
        some: { paymentStatus: PaymentStatus.SUCCEEDED, deletedAt: null },
      },
      AND: [
        unplacedAfterMove(),
        {
          OR: [
            {
              occurrences: {
                some: { ...RELEASED_ROW, startsAt: { lt: startedBefore } },
              },
            },
            restoreFailedBefore(now),
          ],
        },
      ],
    },
  };
}

/** The idle probe's question: is any parked consultation past its deadline? */
export async function hasAgedParkedConsultation(
  db: PrismaLike,
  now: Date,
): Promise<boolean> {
  const row = await db.consultation.findFirst({
    where: agedParkedConsultationWhere(now),
    select: { id: true },
  });
  return row !== null;
}

const PARKED_SELECT = {
  id: true,
  updatedAt: true,
  appointment: {
    select: {
      id: true,
      organizationId: true,
      occurrences: {
        where: RELEASED_ROW,
        orderBy: { startsAt: "asc" as const },
        select: { id: true, startsAt: true },
      },
      rescheduleRequests: {
        where: { status: { in: PARK_ENDINGS }, restoredAt: null },
        orderBy: { resolvedAt: "desc" as const },
        take: 1,
        select: { initiatorRole: true },
      },
    },
  },
  requestedBy: { select: { user: { select: { id: true, name: true } } } },
  consultationPlan: {
    select: {
      title: true,
      expertProfileId: true,
      expertProfile: {
        select: { user: { select: { id: true, name: true } } },
      },
    },
  },
} satisfies Prisma.ConsultationSelect;

type ParkedRow = Prisma.ConsultationGetPayload<{
  select: typeof PARKED_SELECT;
}>;

type ParkedKeyset = { updatedAt: Date; id: string };

/** The aged-park filter past the last row of the previous page, in (updatedAt asc, id asc) order. */
function agedParkedAfter(
  now: Date,
  after: ParkedKeyset | null,
): Prisma.ConsultationWhereInput {
  const where = agedParkedConsultationWhere(now);
  if (!after) return where;
  return {
    AND: [
      where,
      {
        OR: [
          { updatedAt: { gt: after.updatedAt } },
          { updatedAt: after.updatedAt, id: { gt: after.id } },
        ],
      },
    ],
  };
}

const parkedRefundKey = (consultationId: string, paymentId: string) =>
  `parked-consultation:${consultationId}:${paymentId}`;

type CancelledParked = {
  markers: RefundOwedMarker[];
  notice: StagedRequestExpiredNotice;
};

/** One aged park, cancelled under the appointment lock in one Serializable commit. */
async function cancelOneParked(
  row: ParkedRow,
  appointmentId: string,
  now: Date,
): Promise<CancelledParked> {
  const expertInitiated =
    row.appointment?.rescheduleRequests[0]?.initiatorRole ===
    RescheduleInitiatorRole.EXPERT;
  const learnerUserId = row.requestedBy?.user?.id ?? null;
  const expertUserId = row.consultationPlan?.expertProfile?.user?.id ?? null;
  return withAppointmentLock(appointmentId, () =>
    withSerializableRetry(() =>
      prisma.$transaction(
        async (tx) => {
          await transitionConsultationRequest(tx, {
            where: { ...agedParkedConsultationWhere(now), id: row.id },
            to: AppointmentStatus.CANCELLED,
            fromIn: CANCELLABLE_PARKED,
            data: {
              cancelledAt: now,
              cancelledById: null,
              cancellationReason: expertInitiated
                ? CancellationReason.EXPERT_UNAVAILABLE
                : CancellationReason.OTHER,
              cancellationNotes: PARKED_CONSULTATION_REASON,
            },
            actorUserId: null,
            appointmentId,
            reason: PARKED_CONSULTATION_REASON,
          });
          const released = row.appointment?.occurrences ?? [];
          // Tombstoned like the cancel door's rows, so no `deletedAt: null` reader still sees them.
          await transitionOccurrenceCompletion(tx, {
            where: { appointmentId, ...RELEASED_ROW },
            to: OccurrenceCompletionStatus.CANCELLED,
            data: { deletedAt: now },
            allowZero: true,
          });
          await transitionParticipant(tx, { appointmentId }, "CANCELLED");
          const markers = await stampWholeRefunds(tx, appointmentId, {
            keyOf: (paymentId) => parkedRefundKey(row.id, paymentId),
            reason:
              "parked consultation never re-placed: automatic full refund",
          });
          // The expert moved the session and never placed it again: their miss.
          if (expertInitiated && row.consultationPlan?.expertProfileId) {
            await recordExpertStrike(tx, {
              expertProfileId: row.consultationPlan.expertProfileId,
              cause: "EXPERT_CANCEL",
              appointmentId,
              occurrenceIds: released.map((o) => o.id),
              organizationId: row.appointment?.organizationId ?? null,
            });
          }
          const notice = await stageRequestEndedNotice(
            tx,
            {
              appointmentId,
              organizationId: row.appointment?.organizationId ?? null,
              learnerName: row.requestedBy?.user?.name ?? "Learner",
              expertName:
                row.consultationPlan?.expertProfile?.user?.name ?? "Expert",
              planTitle: row.consultationPlan?.title ?? "Consultation",
              appointmentType: "CONSULTATION",
              startsAt: released[0]?.startsAt ?? null,
              reason: PARKED_CONSULTATION_REASON,
            },
            {
              recipients: [learnerUserId, expertUserId].flatMap((id) =>
                id ? [id] : [],
              ),
              attendeeUserIds: learnerUserId ? [learnerUserId] : [],
              refundText: PARKED_REFUND_TEXT,
              refundUserIds: learnerUserId ? [learnerUserId] : [],
            },
          );
          return { markers, notice };
        },
        {
          ...SLOT_TRANSITION_TX_OPTIONS,
          isolationLevel: Prisma.TransactionIsolationLevel.Serializable,
        },
      ),
    ),
  );
}

export interface ParkedConsultationSweepResult {
  cancelled: number;
  issued: number;
  failures: number;
  errors: string[];
}

/** Owes the client's DM and room removal after the commit; `drain-vendor-revocations` drives it, not this money sweep. */
async function oweParkedAccessRevocation(
  row: ParkedRow,
  appointmentId: string,
): Promise<void> {
  const learnerUserId = row.requestedBy?.user?.id;
  if (!learnerUserId) return;
  await persistSeatRevocation(appointmentId, [learnerUserId]);
}

/** Cancels one aged park and returns its markers; a row another writer holds returns none. */
async function settleOneParked(
  row: ParkedRow,
  now: Date,
  result: ParkedConsultationSweepResult,
  failures: RunFailureReporter,
): Promise<RefundOwedMarker[]> {
  const appointmentId = row.appointment?.id;
  if (!appointmentId) return [];
  try {
    const done = await cancelOneParked(row, appointmentId, now);
    result.cancelled += 1;
    await oweParkedAccessRevocation(row, appointmentId);
    await attemptStagedRequestExpired(done.notice, EMAIL_BUDGET_MS.JOB);
    return done.markers;
  } catch (error) {
    // Moved since the read, or a live writer holds the booking: the next run decides.
    if (
      error instanceof IllegalTransitionError ||
      error instanceof AppointmentBusyError
    ) {
      return [];
    }
    if (error instanceof ParkedRefundHeldError) {
      result.errors.push(
        `Parked consultation ${row.id} waits: ${error.message}`,
      );
      return [];
    }
    const lockDown = error instanceof BookingLockUnavailableError;
    failures.add(
      lockDown ? "parked-consultation-lock" : "parked-consultation-cancel",
      error,
      { consultationId: row.id },
    );
    result.errors.push(`Failed to cancel parked consultation ${row.id}`);
    return [];
  }
}

/** Drives the committed markers until the run's deadline; `retry-auto-refunds` drives the rest. */
async function driveParkedRefunds(
  markers: RefundOwedMarker[],
  pastDeadline: () => boolean,
  result: ParkedConsultationSweepResult,
  failures: RunFailureReporter,
): Promise<void> {
  for (const marker of markers) {
    if (pastDeadline()) return;
    const outcome = await driveRefundOwed(marker);
    if (outcome.kind === "refunded") result.issued += 1;
    else if (outcome.kind === "failed") {
      result.failures += 1;
      failures.add("parked-consultation-refund", outcome.error, {
        paymentId: marker.paymentId,
      });
    }
  }
}

/**
 * Cancels consultations parked past their deadline, oldest first, paging past
 * rows that wait or fail until the cap's cancellations or the run deadline:
 * the request CAS carries the park and money
 * predicates, the released rows close and are tombstoned, the participants are
 * cancelled, a full refund is owed in the same commit (driven after it,
 * re-driven by `retry-auto-refunds`), an expert who started the move takes a
 * strike, the client's Stream access is owed to the revocation sweep, and both
 * sides are told through the outbox.
 * Sentry hears once per run.
 */
export async function cancelAgedParkedConsultations(
  opts: { maxRows?: number; now?: Date; pastDeadline?: () => boolean } = {},
): Promise<ParkedConsultationSweepResult> {
  const now = opts.now ?? new Date();
  const pastDeadline = opts.pastDeadline ?? startDeadline();
  const failures = createRunFailureReporter("bookings");
  const result: ParkedConsultationSweepResult = {
    cancelled: 0,
    issued: 0,
    failures: 0,
    errors: [],
  };
  const cap = Math.min(opts.maxRows ?? PARKED_PER_RUN, PARKED_PER_RUN);
  try {
    const markers: RefundOwedMarker[] = [];
    let after: ParkedKeyset | null = null;
    while (result.cancelled < cap && !pastDeadline()) {
      let rows: ParkedRow[];
      try {
        rows = await prisma.consultation.findMany({
          where: agedParkedAfter(now, after),
          select: PARKED_SELECT,
          orderBy: [{ updatedAt: "asc" }, { id: "asc" }],
          take: PARKED_PER_RUN,
        });
      } catch (error) {
        // A later page's failed read still drives the markers already committed.
        failures.add("parked-consultation-read", error);
        result.errors.push(`Failed to read parked consultations: ${error}`);
        break;
      }
      for (const row of rows) {
        if (pastDeadline() || result.cancelled >= cap) break;
        markers.push(...(await settleOneParked(row, now, result, failures)));
      }
      const last = rows.at(-1);
      if (!last || rows.length < PARKED_PER_RUN) break;
      after = { updatedAt: last.updatedAt, id: last.id };
    }
    await driveParkedRefunds(markers, pastDeadline, result, failures);
  } catch (error) {
    failures.add("parked-consultation-read", error);
    result.errors.push(`Failed to read parked consultations: ${error}`);
  } finally {
    failures.flush();
  }
  return result;
}
