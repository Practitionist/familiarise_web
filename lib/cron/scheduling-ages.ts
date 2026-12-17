import { PaymentStatus, TrialStatus, type Prisma } from "@prisma/client";
import type { Tx } from "@/lib/prisma";
import type { SchedulingAges } from "@/lib/observability/betterstack-telemetry";
import {
  COMPLETION_BUFFER_HOURS,
  undecidedSlotWhere,
} from "@/scripts/appointments/auto-complete-appointments";
import { lapsedProposalWhere } from "@/scripts/appointments/expire-reschedule-proposals";
import {
  PENDING_CONSULTATION_EXPIRATION_HOURS,
  PENDING_EXPIRATION_DAYS,
  stalePendingConsultationWhere,
  stalePendingSubscriptionWhere,
} from "@/scripts/appointments/expire-stale-requests";
import { streamRevocationDueWhere } from "@/scripts/cleanup/retry-moderation-enforcement";

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
const CONSULTATION_HOLD_MS = PENDING_CONSULTATION_EXPIRATION_HOURS * HOUR_MS;
const MENTORSHIP_HOLD_MS = PENDING_EXPIRATION_DAYS * DAY_MS;
const OUTCOME_BUFFER_MS = COMPLETION_BUFFER_HOURS * HOUR_MS;

/** The lapsed arm of `expire-unpaid-trials`, whose builder is private; the gauge suite holds the two equal. */
function unpaidLapsedTrialWhere(now: Date): Prisma.TrialWhereInput {
  return {
    paymentId: null,
    status: TrialStatus.AWAITING_PAYMENT,
    OR: [{ paymentDueAt: { lt: now } }, { paymentDueAt: null }],
  };
}

/** A payment with no `expiresAt` lapses this long after it was created, as `abandoned-payments` reads it. */
const LEGACY_HOLD_MS = 35 * 60 * 1000;

/**
 * A lapsed PENDING payment on a booking `abandoned-payments` would release: its
 * cohort, whose builders are private, read from the payment so the hold's own
 * expiry is the due point. The gauge suite holds the two equal.
 */
function lapsedHoldPaymentWhere(now: Date): Prisma.PaymentWhereInput {
  const legacyCutoff = new Date(now.getTime() - LEGACY_HOLD_MS);
  const lapsed: Prisma.PaymentWhereInput = {
    paymentStatus: PaymentStatus.PENDING,
    OR: [
      { expiresAt: { lt: now } },
      { expiresAt: null, createdAt: { lt: legacyCutoff } },
    ],
  };
  const holdsTime: Prisma.AppointmentWhereInput[] = [
    { occurrences: { some: { isTentative: true, deletedAt: null } } },
    { webinar: { isNot: null } },
    { class: { isNot: null } },
  ];
  return {
    AND: [
      lapsed,
      {
        appointment: {
          deletedAt: null,
          payments: { some: lapsed },
          OR: holdsTime,
        },
      },
    ],
  };
}

const after = (from: Date, ms: number) => new Date(from.getTime() + ms);

/**
 * One read per cohort: the due point of its oldest owed row, or null when
 * nothing is owed. Each is a `findFirst` in the order the cohort's index
 * serves, through the `where` its sweep reads.
 */
const READS: readonly {
  gauge: keyof SchedulingAges;
  oldestDue: (tx: Tx, now: Date) => Promise<Date | null>;
}[] = [
  {
    gauge: "unpaidTrialHolds",
    oldestDue: async (tx, now) => {
      const trial = await tx.trial.findFirst({
        where: unpaidLapsedTrialWhere(now),
        orderBy: { paymentDueAt: "asc" },
        select: { paymentDueAt: true, createdAt: true },
      });
      // A deadline that was never minted is owed since the trial was created.
      return trial ? (trial.paymentDueAt ?? trial.createdAt) : null;
    },
  },
  {
    gauge: "rescheduleProposals",
    oldestDue: async (tx, now) => {
      const proposal = await tx.rescheduleRequest.findFirst({
        where: lapsedProposalWhere(now),
        orderBy: { expiresAt: "asc" },
        select: { expiresAt: true },
      });
      return proposal?.expiresAt ?? null;
    },
  },
  {
    gauge: "checkoutHolds",
    oldestDue: async (tx, now) => {
      const payment = await tx.payment.findFirst({
        where: lapsedHoldPaymentWhere(now),
        orderBy: { expiresAt: "asc" },
        select: { expiresAt: true, createdAt: true },
      });
      if (!payment) return null;
      return payment.expiresAt ?? after(payment.createdAt, LEGACY_HOLD_MS);
    },
  },
  {
    gauge: "staleRequests",
    oldestDue: async (tx, now) => {
      const request = await tx.consultation.findFirst({
        where: stalePendingConsultationWhere(after(now, -CONSULTATION_HOLD_MS)),
        orderBy: { requestedAt: "asc" },
        select: { requestedAt: true },
      });
      return request ? after(request.requestedAt, CONSULTATION_HOLD_MS) : null;
    },
  },
  {
    gauge: "staleRequests",
    oldestDue: async (tx, now) => {
      const request = await tx.mentorship.findFirst({
        where: stalePendingSubscriptionWhere(after(now, -MENTORSHIP_HOLD_MS)),
        orderBy: { requestedAt: "asc" },
        select: { requestedAt: true },
      });
      return request ? after(request.requestedAt, MENTORSHIP_HOLD_MS) : null;
    },
  },
  {
    gauge: "accessRevocations",
    oldestDue: async (tx, now) => {
      // The drainer's own order, so this is the row it takes next, aged from when it was staged.
      const revocation = await tx.streamRevocationOutbox.findFirst({
        where: streamRevocationDueWhere(now),
        orderBy: { createdAt: "asc" },
        select: { createdAt: true },
      });
      return revocation?.createdAt ?? null;
    },
  },
  {
    gauge: "sessionOutcomes",
    oldestDue: async (tx, now) => {
      const session = await tx.appointmentOccurrence.findFirst({
        where: undecidedSlotWhere(after(now, -OUTCOME_BUFFER_MS)),
        orderBy: { endsAt: "asc" },
        select: { endsAt: true },
      });
      // Due when the sweep may first decide it: the booked end plus the buffer.
      return session ? after(session.endsAt, OUTCOME_BUFFER_MS) : null;
    },
  },
];

const GAUGES = [...new Set(READS.map((read) => read.gauge))];

/**
 * The scheduling gauges that were read: seconds the oldest row each sweep still
 * owes is past its due point, 0 when its cohort is empty. One statement per
 * read, each started only while `outOfTime` is false. A gauge whose reads did
 * not all run is left out, never reported as 0, and the first read that throws
 * ends the reads with one log line: it has aborted their transaction.
 */
export async function readSchedulingAges(
  tx: Tx,
  now: Date,
  outOfTime: () => boolean,
): Promise<Partial<SchedulingAges>> {
  const ages: Partial<SchedulingAges> = {};
  for (const gauge of GAUGES) {
    let seconds = 0;
    for (const read of READS) {
      if (read.gauge !== gauge) continue;
      if (outOfTime()) return ages;
      let due: Date | null;
      try {
        due = await read.oldestDue(tx, now);
      } catch {
        console.warn(
          JSON.stringify({ event: "scheduling-ages-failed", gauge }),
        );
        return ages;
      }
      if (!due) continue;
      const late = Math.round((now.getTime() - due.getTime()) / 1000);
      seconds = Math.max(seconds, late);
    }
    ages[gauge] = seconds;
  }
  return ages;
}
