/**
 * Unpaid Trial Expiry - Core Logic
 *
 * Cancels a paid trial the learner never paid for once `paymentDueAt` (15 minutes
 * before the session at the latest) has passed. Its time is already free by the
 * clock (`buildDeadHoldFilter`); this ends the row, tells both parties and lets
 * the pair book again. No money moves: nothing was captured.
 *
 * The held appointment is tombstoned too (softCancelTrialAppointment), so the
 * occurrence stops arming the overlap constraint and the seats read CANCELLED.
 *
 * The learner is not penalised: a cancelled trial frees the
 * learner-expert pair, so they can request again. See
 * lib/trials/eligibility.ts.
 *
 * The run also ends trials left without a time (lib/trials/parked-trial.ts).
 *
 * Registered as `expire-unpaid-trials` in lib/cron/cleanup-registry.ts and run by
 * the ticker every 15 minutes (`TARGET_EVERY_MINUTES` in lib/cron/schedule.ts).
 */

import { TRIAL_LAPSED_REASON } from "@/lib/trials/eligibility";
import { Prisma, TrialStatus } from "@prisma/client";

import { withCronLock } from "@/lib/cron/with-cron-lock";
import { transitionTrial } from "@/lib/booking/transitions";
import {
  expirePendingPaymentsInTx,
  type GatewayCancel,
} from "@/lib/booking/pending-payment-expiry";
import { cancelPaymentIntent } from "@/scripts/payments/cleanup-abandoned-payments";
import { IllegalTransitionError } from "@/lib/enterprise/transitions";
import { softCancelTrialAppointment } from "@/lib/trials/cancellation";
import { endParkedTrials, hasParkedTrial } from "@/lib/trials/parked-trial";
import {
  prepareTrialLifecycleEmail,
  stageTrialLifecycleEmail,
  type TrialLifecycleEmailArgs,
} from "@/lib/email/senders/booking";
import { notifyTrialCancelled } from "@/lib/novu/service";
import {
  flushNotificationsAfter,
  type StagedNotificationBundle,
} from "@/lib/novu/stage-then-attempt";
import { goHref } from "@/lib/dashboard/go";
import { createRunFailureReporter } from "@/lib/observability/run-failures";
import prisma from "../../lib/prisma";
import type { PrismaLike } from "../../lib/prisma";

// Per-trial failures collapse to one event per op when the run ends.
const runFailures = createRunFailureReporter("trials");

export interface ExpireUnpaidTrialsResult {
  success: boolean;
  trialsExpired: number;
  /** Trials ended after 7 days without a time. */
  parkedTrialsEnded: number;
  errors: string[];
  timestamp: string;
}

/**
 * Expire unpaid trial sessions.
 */
// #476 — locked at the core so every entry (GH Actions / HTTP) shares one
// mutual exclusion. #1775 C-12 — fail-closed: arm (ii) refunds money.
//
// `maxTrials` is the Netlify ticker's bite (#1583 P1). The cohort below is a
// loop of 500-row batches (4 × 500 for Actions) and each row costs a guarded
// transition, a tombstone and a bell — plus, in arm (ii), a full gateway
// refund. CANCELLED leaves the cohort and there is no persisted cursor, so a
// smaller cap is a budget and not a drop.
export async function expireUnpaidTrials(opts?: {
  maxTrials?: number;
}): Promise<ExpireUnpaidTrialsResult> {
  const maxTrials =
    opts?.maxTrials && opts.maxTrials > 0
      ? Math.floor(opts.maxTrials)
      : BATCH_SIZE * MAX_BATCHES_PER_RUN;
  return withCronLock(
    "expire-unpaid-trials",
    { failMode: "closed" },
    ({ signal }) => expireUnpaidTrialsUnlocked(maxTrials, signal),
  );
}

/** One guarded transition per lapsed trial, and the batch/run bounds. */
const BATCH_SIZE = 500;
const MAX_BATCHES_PER_RUN = 4;

/** What the tombstone and the learner notice need, read with the cohort. */
const EXPIRY_SELECT = {
  id: true,
  appointmentId: true,
  learnerProfile: { select: { user: { select: { id: true, name: true } } } },
  mentorshipPlan: {
    select: {
      title: true,
      expertProfile: { select: { user: { select: { name: true } } } },
    },
  },
  appointment: {
    select: {
      organizationId: true,
      occurrences: {
        where: { deletedAt: null },
        orderBy: { startsAt: "asc" as const },
        take: 1,
        select: { startsAt: true },
      },
    },
  },
} as const;

type LapsedTrial = {
  id: string;
  appointmentId: string | null;
  learnerProfile: { user: { id: string; name: string | null } };
  mentorshipPlan: {
    title: string;
    expertProfile: { user: { name: string | null } };
  };
  appointment: {
    organizationId?: string | null;
    occurrences: { startsAt: Date }[];
  } | null;
};

/**
 * Moves a trial whose step failed to the back of its `updatedAt asc` cohort,
 * so one poison row cannot head every bounded run.
 */
async function rotateTrial(trialId: string): Promise<void> {
  try {
    await prisma.trial.updateMany({
      where: { id: trialId },
      data: { updatedAt: new Date() },
    });
  } catch (error) {
    console.warn(`⚠️ Could not rotate trial ${trialId}:`, describe(error));
  }
}

/**
 * Expire one lapsed trial through the guarded transition. Returns true when
 * it moved. Throws on anything but a lost race; the caller records the
 * failure and rotates the row.
 */
async function expireOneTrial(trial: LapsedTrial, now: Date): Promise<boolean> {
  const learnerUserId = trial.learnerProfile.user.id;
  const dashboardUrl = goHref("client", "appointments");
  const expertName = trial.mentorshipPlan.expertProfile.user.name || "Expert";
  const learnerName = trial.learnerProfile.user.name || "User";
  const startsAt = trial.appointment?.occurrences[0]?.startsAt;
  const cancelBellInput = {
    organizationId: trial.appointment?.organizationId ?? undefined,
    expertName,
    learnerName,
    planTitle: trial.mentorshipPlan.title,
    status: TrialStatus.CANCELLED,
    dateTime: startsAt?.toISOString(),
    dashboardUrl,
  };
  const emailArgs: TrialLifecycleEmailArgs = {
    trialId: trial.id,
    userIds: [learnerUserId],
    attendeeUserIds: [learnerUserId],
    kind: "TRIAL_CANCELLED",
    planTitle: trial.mentorshipPlan.title,
    expertName,
    learnerName,
    startsAt,
    dashboardUrl,
  };
  // Rendered before the transaction; a failed render is rendered again inside it.
  const emailPre = await prepareTrialLifecycleEmail(emailArgs).catch(
    () => null,
  );

  let gatewayCancels: GatewayCancel[] = [];
  let notices: StagedNotificationBundle = {};
  try {
    await prisma.$transaction(async (tx) => {
      // The held time's unpaid order dies first, in the capture's lock order
      // (payment → trial), so the cancelled trial leaves nothing payable.
      if (trial.appointmentId) {
        ({ gatewayCancels } = await expirePendingPaymentsInTx(tx, {
          appointmentId: trial.appointmentId,
          reason: TRIAL_LAPSED_REASON,
        }));
      }
      await transitionTrial(tx, {
        where: { id: trial.id },
        to: TrialStatus.CANCELLED,
        fromIn: [TrialStatus.AWAITING_PAYMENT],
        // Repeat the cohort's predicate inside the CAS: a pay-link re-minted
        // (deadline moved) or a capture (paymentId set) since the read must
        // match zero rows. No money moves in this arm.
        whereAnd: unpaidLapsedWhere(now),
        data: {
          // The link is dead once cancelled; leaving it would let a stale
          // dashboard row send someone to a checkout for a released slot.
          pendingPaymentUrl: null,
          paymentDueAt: null,
        },
        reason: TRIAL_LAPSED_REASON,
      });
      // The learner's notice commits with the cancel: the bell always, and the
      // email unless it cannot be rendered, which never keeps the hold alive.
      const bells = await notifyTrialCancelled(
        [learnerUserId],
        cancelBellInput,
        `trial-cancelled:${trial.id}`,
        { tx },
      );
      const emails = await stageTrialLifecycleEmail(tx, emailArgs, emailPre);
      notices = {
        bells: bells.map((bell) => bell.staged),
        emails: [{ rows: emails, emailType: "TRIAL_CANCELLED" }],
      };
    });
  } catch (error) {
    // Scheduled or paid between the read and the write — the payment
    // wins, and there is nothing left to expire.
    if (error instanceof IllegalTransitionError) return false;
    throw error;
  }

  // The CAS win owns the held call: the appointment/occurrence tombstone and
  // the participants' CANCELLED ride it, in a second transaction after this
  // one commits. A failure here is isolated: the trial is CANCELLED already,
  // and the repair cohort below re-tombstones it on the next run.
  if (trial.appointmentId) {
    await tombstoneHeldCall(trial.id, trial.appointmentId);
  }
  // Best-effort: a capture that still lands on EXPIRED is parked and refunded.
  for (const cancel of gatewayCancels) {
    try {
      await cancelPaymentIntent(cancel.paymentIntent, cancel.gateway);
    } catch (error) {
      runFailures.add(
        "expire-unpaid-trials-gateway-cancel",
        error,
        { trialId: trial.id },
        { expected: true },
      );
    }
  }
  // Delivery is attempted after the commit; the relays send whatever this leaves.
  try {
    await flushNotificationsAfter(notices, "expire-unpaid-trials.lapsed");
  } catch (error) {
    runFailures.add(
      "expire-unpaid-trials-notify",
      error,
      { trialId: trial.id },
      { expected: true },
    );
  }
  return true;
}

async function tombstoneHeldCall(
  trialId: string,
  appointmentId: string,
): Promise<boolean> {
  try {
    await softCancelTrialAppointment(appointmentId);
    return true;
  } catch (error) {
    runFailures.add("expire-unpaid-trials-tombstone", error, {
      trialId,
      appointmentId,
    });
    return false;
  }
}

/**
 * A CANCELLED trial whose held call is still live: the tombstone step failed
 * after the CAS committed, or the row predates #1591 J4-P0-03. The
 * AWAITING_PAYMENT cohort never revisits it, so this bounded pass does.
 */
const REPAIR_BATCH_SIZE = 50;
function untombstonedCancelledTrialWhere(): Prisma.TrialWhereInput {
  return {
    status: TrialStatus.CANCELLED,
    appointment: { deletedAt: null },
  };
}

async function repairUntombstonedCancelledTrials(
  signal: AbortSignal,
): Promise<number> {
  const stale = await prisma.trial.findMany({
    where: untombstonedCancelledTrialWhere(),
    orderBy: [{ updatedAt: "asc" }, { id: "asc" }],
    take: REPAIR_BATCH_SIZE,
    select: { id: true, appointmentId: true },
  });
  let repaired = 0;
  for (const row of stale) {
    if (signal.aborted) break;
    if (!row.appointmentId) continue;
    if (await tombstoneHeldCall(row.id, row.appointmentId)) repaired += 1;
    else await rotateTrial(row.id);
  }
  return repaired;
}

/** An unpaid trial past its pay window (a never-minted null deadline included). */
function unpaidLapsedWhere(now: Date): Prisma.TrialWhereInput {
  return {
    paymentId: null,
    status: TrialStatus.AWAITING_PAYMENT,
    OR: [{ paymentDueAt: { lt: now } }, { paymentDueAt: null }],
  };
}

/** Probes every arm: a lapsed unpaid trial, a cancelled one whose held call is still live, or one 7 days without a time. */
export async function hasUnpaidTrialWork(
  db: PrismaLike,
  now: Date,
  outOfTime: () => boolean,
): Promise<boolean> {
  if (outOfTime()) return true;
  const trial = await db.trial.findFirst({
    where: {
      OR: [unpaidLapsedWhere(now), untombstonedCancelledTrialWhere()],
    },
    select: { id: true },
  });
  if (trial !== null || outOfTime()) return true;
  return hasParkedTrial(db, now);
}

async function expireUnpaidTrialsUnlocked(
  maxTrials: number,
  signal: AbortSignal,
): Promise<ExpireUnpaidTrialsResult> {
  const errors: string[] = [];
  let trialsExpired = 0;
  let parkedTrialsEnded = 0;
  const now = new Date();

  console.log("🧹 Starting unpaid trial expiry...");
  console.log(`   Per-run cap: ${maxTrials} trial(s)`);

  // Each arm has its own try, so a failure in one never skips the money arm.
  try {
    // One guarded transition per lapsed trial rather than a bulk updateMany.
    // fromIn repeats the cohort read's status inside the CAS where: a capture
    // that moves AWAITING_PAYMENT → SCHEDULED between the read and the write
    // matches zero rows instead of cancelling a paid trial (doctrine rule 5).
    // Each move also appends the BookingStatusHistory row every other writer
    // emits. Idempotent: CANCELLED leaves the cohort, and a failed row is
    // rotated behind the rest by `updatedAt`.
    let processed = 0;
    for (;;) {
      if (processed >= maxTrials || signal.aborted) break;
      // A null paymentDueAt on AWAITING_PAYMENT means the pay-link was never
      // minted after acceptance; holding a slot nobody can pay for is the worst case.
      const stale = await prisma.trial.findMany({
        where: unpaidLapsedWhere(now),
        orderBy: [{ updatedAt: "asc" }, { id: "asc" }],
        take: Math.min(BATCH_SIZE, maxTrials - processed),
        select: EXPIRY_SELECT,
      });
      if (stale.length === 0) break;

      for (const row of stale) {
        if (signal.aborted) break;
        processed += 1;
        try {
          if (await expireOneTrial(row, now)) trialsExpired += 1;
        } catch (error) {
          errors.push(`Failed to expire trial ${row.id}: ${describe(error)}`);
          runFailures.add("expire-unpaid-trials-expire", error, {
            trialId: row.id,
          });
          await rotateTrial(row.id);
        }
      }

      if (stale.length < BATCH_SIZE) break;
    }
    console.log(`   Trials expired: ${trialsExpired}`);
  } catch (error) {
    errors.push(`Lapsed-trial arm failed: ${describe(error)}`);
  }

  try {
    const repaired = await repairUntombstonedCancelledTrials(signal);
    if (repaired > 0) console.log(`   Held calls re-tombstoned: ${repaired}`);
  } catch (error) {
    errors.push(`Repair arm failed: ${describe(error)}`);
  }

  try {
    const parked = await endParkedTrials({
      now,
      signal,
      failures: runFailures,
    });
    parkedTrialsEnded = parked.ended;
    errors.push(...parked.errors);
    console.log(`   Trials without a time ended: ${parkedTrialsEnded}`);
  } catch (error) {
    errors.push(`Trials without a time arm failed: ${describe(error)}`);
  }

  runFailures.flush();
  if (errors.length > 0) {
    console.error("❌ Unpaid trial expiry finished with errors:", errors);
  }

  return {
    success: errors.length === 0,
    trialsExpired,
    parkedTrialsEnded,
    errors,
    timestamp: now.toISOString(),
  };
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
