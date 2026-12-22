/**
 * Releases abandoned tentative holds: a tentative slot with no successful
 * payment, last written over 24 hours ago, whose booking is not under review,
 * a draft, live or being moved, is cancelled with a tombstone (`CANCELLED` plus
 * `deletedAt`); the row is never deleted. Runs every 15 minutes, started only
 * from the `tentative-occurrences` entry of `lib/cron/cleanup-registry.ts`.
 */

import prisma from "../../lib/prisma";
import type { PrismaLike } from "../../lib/prisma";
import {
  PaymentStatus,
  OccurrenceCompletionStatus,
  type Prisma,
} from "@prisma/client";
import { withCronLock, LONG_JOB_TTL_MS } from "@/lib/cron/with-cron-lock";
import { transitionSlotsInChunks } from "@/lib/booking/slot-release";
import { RESCHEDULE_OPEN_STATUSES } from "@/lib/booking/transitions";

// Hours, not days: gateway orders expire well inside a day, and a longer hold
// keeps a learner from rebooking the time. 24h keeps margin over
// Payment.expiresAt and the 15-minute job cadence; the parent status guard
// below still protects requests under consultant review.
const TENTATIVE_EXPIRATION_HOURS = 24;

const REVIEWING = ["PENDING", "APPROVED_PENDING_PAYMENT"] as const;
// A draft keeps the times its host typed until publish confirms them or the event ends.
const KEPT_EVENT = ["DRAFT", "SCHEDULED"] as const;
// A trial holding its time: the unpaid-trial sweep ends an unpaid hold.
const LIVE_TRIAL = ["AWAITING_PAYMENT", "SCHEDULED"] as const;

/**
 * A live tentative hold with no successful payment whose parent is not under
 * review, a draft or live event or a live trial, and whose booking has no open
 * reschedule request (a session released for a move is tentative until that
 * request ends); the release CAS re-states it under the row lock.
 */
function releasableTentativeWhere() {
  return {
    isTentative: true,
    deletedAt: null,
    appointment: {
      payments: { none: { paymentStatus: PaymentStatus.SUCCEEDED } },
      rescheduleRequests: {
        none: { status: { in: RESCHEDULE_OPEN_STATUSES } },
      },
      AND: [
        {
          OR: [
            { consultation: null },
            { consultation: { status: { notIn: [...REVIEWING] } } },
          ],
        },
        {
          OR: [
            { mentorship: null },
            { mentorship: { status: { notIn: [...REVIEWING] } } },
          ],
        },
        {
          OR: [
            { webinar: null },
            { webinar: { status: { notIn: [...KEPT_EVENT] } } },
          ],
        },
        {
          OR: [
            { class: null },
            { class: { status: { notIn: [...KEPT_EVENT] } } },
          ],
        },
        {
          OR: [
            { trial: null },
            { trial: { status: { notIn: [...LIVE_TRIAL] } } },
          ],
        },
      ],
    },
  } satisfies Prisma.AppointmentOccurrenceWhereInput;
}

/** Grace runs from the last write, so a reschedule that re-holds an old row gets the full window. */
function staleTentativeWhere(expirationDate: Date) {
  return {
    ...releasableTentativeWhere(),
    updatedAt: { lt: expirationDate },
  } satisfies Prisma.AppointmentOccurrenceWhereInput;
}

const tentativeExpiration = (nowMs: number) =>
  new Date(nowMs - TENTATIVE_EXPIRATION_HOURS * 60 * 60 * 1000);

export async function hasTentativeOccurrenceWork(
  db: PrismaLike,
  now: Date,
  outOfTime: () => boolean,
): Promise<boolean> {
  if (outOfTime()) return true;
  const row = await db.appointmentOccurrence.findFirst({
    where: staleTentativeWhere(tentativeExpiration(now.getTime())),
    select: { id: true },
  });
  return row !== null;
}

export interface TentativeSlotCleanupResult {
  success: boolean;
  slotsReleased: number;
  appointmentsAffected: number;
  errors: string[];
  timestamp: string;
}

// Rows per run when the caller sends no limit. The cohort is read oldest
// first, so each 15-minute run continues the backlog the last one left.
const MAX_SLOTS_PER_RUN = 5000;

/**
 * Find and release stale tentative slots
 *
 * `maxPerRun` bounds one run. The ticker sends 200 (`TARGET_LIMITS`), sized
 * for its 15 s abort on this target: the cohort read filters on five parent
 * relations and the release takes a row lock per slot. The write stamps
 * `deletedAt`, which takes the row out of the cohort the next read collects,
 * so a smaller cap is a budget and not a drop.
 */
// Locked at the core so every caller shares one mutual exclusion; fail-closed:
// this releases holds, so a silent unlocked double-run when the lease cannot
// be taken is worse than a missed 15-minute tick. The release itself stays
// CAS-guarded; the lock is what collapses a double-fire to a single run.
export async function cleanupTentativeOccurrences(opts?: {
  maxPerRun?: number;
}): Promise<TentativeSlotCleanupResult> {
  const maxPerRun =
    opts?.maxPerRun && opts.maxPerRun > 0
      ? Math.floor(opts.maxPerRun)
      : MAX_SLOTS_PER_RUN;
  return withCronLock(
    "cleanup-tentative-occurrences",
    { failMode: "closed", ttlMs: LONG_JOB_TTL_MS },
    () => cleanupTentativeSlotsUnlocked(maxPerRun),
  );
}

async function cleanupTentativeSlotsUnlocked(
  maxPerRun: number,
): Promise<TentativeSlotCleanupResult> {
  const errors: string[] = [];
  let slotsReleased = 0;
  const appointmentsAffected = new Set<string>();

  const expirationDate = tentativeExpiration(Date.now());

  console.log("🧹 Starting tentative slot cleanup...");
  console.log(`   Expiration threshold: ${TENTATIVE_EXPIRATION_HOURS} hours`);
  console.log(`   Per-run cap: ${maxPerRun} slot(s)`);

  try {
    // Find tentative slots with no successful payment AND whose parent event
    // is not actively pending review (PENDING / APPROVED_PENDING_PAYMENT).
    // Without this check, we could release slots a consultant is reviewing.
    const staleTentativeSlots = await prisma.appointmentOccurrence.findMany({
      take: maxPerRun,
      orderBy: { updatedAt: "asc" },
      where: staleTentativeWhere(expirationDate),
      // Ids and payment statuses only: the run's log names no person.
      include: {
        appointment: {
          include: {
            payments: { select: { id: true, paymentStatus: true } },
          },
        },
      },
    });

    if (staleTentativeSlots.length >= maxPerRun) {
      console.warn(
        JSON.stringify({
          event: "cleanup_tentative_slots_capped",
          cap: maxPerRun,
          note: "backlog exceeds one run; the next scheduled run continues",
          timestamp: new Date().toISOString(),
        }),
      );
    }

    console.log(`Found ${staleTentativeSlots.length} stale tentative slots`);

    for (const slot of staleTentativeSlots) {
      console.log(`\nProcessing tentative slot ${slot.id}`);
      console.log(`   Appointment ID: ${slot.appointmentId}`);
      console.log(
        `   Created: ${slot.createdAt.toISOString()} (last write ${slot.updatedAt.toISOString()})`,
      );
      console.log(
        `   Slot time: ${slot.startsAt.toISOString()} - ${slot.endsAt.toISOString()}`,
      );

      // Log payment status
      const payments = slot.appointment.payments;
      if (payments.length === 0) {
        console.log(`   Payment: None`);
      } else {
        payments.forEach((p) => {
          console.log(`   Payment ${p.id}: ${p.paymentStatus}`);
        });
      }

      appointmentsAffected.add(slot.appointmentId);
    }

    // Release the stale tentative slots so the consultant's calendar frees
    // up. Doctrine rule 2: the slot is freed by status alone, so this is a
    // CAS soft-cancel — the row survives for support and disputes.
    // Only slots whose IDs we already confirmed are safe to release.
    if (staleTentativeSlots.length > 0) {
      // One transaction so the tombstone and its history rows land together.
      slotsReleased = await transitionSlotsInChunks(
        staleTentativeSlots.map((s) => s.id),
        (idChunk) => ({
          // Re-stated under the row lock: a hold confirmed by a capture, a
          // parent back under review or live, or a move opened since the scan
          // keeps its slot.
          where: { id: { in: idChunk }, ...releasableTentativeWhere() },
          to: OccurrenceCompletionStatus.CANCELLED,
          data: { deletedAt: new Date() },
          // Default from-set on purpose (SCHEDULED / UNVERIFIED / RESCHEDULED):
          // a stale hold in any of them is released. Only COMPLETED is out of
          // reach, because a session that happened is not a stale hold.
          allowZero: true,
        }),
      );

      console.log(`\n✅ Released ${slotsReleased} tentative slots`);
    }

    // Summary
    console.log("\n📊 Tentative Slot Cleanup Summary:");
    console.log(`   Slots released: ${slotsReleased}`);
    console.log(`   Appointments affected: ${appointmentsAffected.size}`);
  } catch (error) {
    const msg = `Failed to cleanup tentative slots: ${error}`;
    console.error(`❌ ${msg}`);
    errors.push(msg);
  }

  return {
    success: errors.length === 0,
    slotsReleased,
    appointmentsAffected: appointmentsAffected.size,
    errors,
    timestamp: new Date().toISOString(),
  };
}
