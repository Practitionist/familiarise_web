/**
 * Abandoned CHARGE_MEMBER overage-charge sweeper (#785, task #25).
 *
 * cycleOverageSoFarPaise (overage-settlement.ts) sums basePaise + surchargePaise over
 * chargeStatus NOT IN (REVERSED, FAILED) — so a never-paid PENDING
 * CHARGE_MEMBER side-charge COUNTS toward maxOveragePerCyclePaise and can
 * hard-block (402 PROGRAM_CAP_EXHAUSTED) the next legitimate booking even though
 * ₹0 was collected. No payment.failed webhook arrives for an abandon-before-pay,
 * so nothing frees the ceiling. This job FAILs abandoned PENDING side-charges; the
 * member can still retry later (FAILED→PENDING via the resume-checkout order route).
 */
import prisma from "@/lib/prisma";
import type { PrismaLike } from "@/lib/prisma";
import type { Prisma } from "@prisma/client";
import { transitionOverage } from "@/lib/payments/billing/overage-transitions";
import { restoreOverageBaseCarve } from "@/lib/payments/billing/overage-base-carve";
import { recordSystemErrorSafe } from "@/lib/enterprise/system-events";
import { withCronLock } from "@/lib/cron/with-cron-lock";

// No success verdict of its own: `failed` is what reads the run as partial, as for every other job.
export interface OverageSweepResult {
  scanned: number;
  /** Charges this run wrote off as FAILED. */
  writtenOff: number;
  /** Rows whose claim threw; each rolled back and stays PENDING for the next run. */
  failed: number;
}

const DEFAULT_AGE_DAYS = 7;

/** Unpaid, never-started CHARGE_MEMBER side-charges created before `cutoff`; shared with the idle probe. */
function abandonedOverageWhere(cutoff: Date): Prisma.OverageEventWhereInput {
  return {
    chargeStatus: "PENDING",
    overageBehavior: "CHARGE_MEMBER",
    createdAt: { lt: cutoff },
    OR: [
      { paymentId: null },
      {
        payment: {
          is: {
            paymentStatus: { not: "SUCCEEDED" },
            paymentIntent: { startsWith: "overage:" },
          },
        },
      },
    ],
  };
}

/** Ticker idle probe at the ticker's default grace window. */
export async function hasAbandonedOverageWork(
  db: PrismaLike,
  now: Date,
  outOfTime: () => boolean,
): Promise<boolean> {
  const cutoff = new Date(now.getTime() - DEFAULT_AGE_DAYS * 86_400_000);
  if (outOfTime()) return true;
  const row = await db.overageEvent.findFirst({
    where: abandonedOverageWhere(cutoff),
    select: { id: true },
  });
  return row !== null;
}

// #476 — locked at the core so the GH Actions entry (jobs/**) and the
// CRON_SECRET HTTP entry (app/api/cleanup/**) share one mutual exclusion.
// fail-closed: FAILing a side-charge twice would double-free the ceiling.
export async function sweepAbandonedOverageCharges(
  opts: { ageDays?: number; limit?: number } = {},
): Promise<OverageSweepResult> {
  return withCronLock(
    "sweep-abandoned-overage-charges",
    { failMode: "closed" },
    ({ signal }) => sweepAbandonedOverageChargesUnlocked(opts, signal),
  );
}

async function sweepAbandonedOverageChargesUnlocked(
  opts: { ageDays?: number; limit?: number },
  signal: AbortSignal,
): Promise<OverageSweepResult> {
  const ageDays = opts.ageDays ?? DEFAULT_AGE_DAYS;
  const limit = opts.limit ?? 500;
  const cutoff = new Date(Date.now() - ageDays * 86_400_000);

  // Abandoned = PENDING CHARGE_MEMBER side-charge older than the grace window
  // whose side-Payment never succeeded AND was never even started at the
  // gateway. #785: the side-Payment's `paymentIntent` is the synthetic
  // `overage:<parentId>` until the member opens resume-checkout, which the
  // order route (app/api/overage/[id]/order) overwrites with the real gateway
  // order id. So `paymentIntent startsWith "overage:"` ⟺ the member never
  // began paying = genuinely abandoned. A charge whose intent was replaced may
  // be captured-but-webhook-stuck; FAILing it would strand collected money
  // (a late capture is now recoverable via FAILED→CHARGED, but don't
  // manufacture that case). The state machine's allowed-from still skips a
  // charge that paid (→CHARGED) between this read and the transition.
  const abandoned = await prisma.overageEvent.findMany({
    where: abandonedOverageWhere(cutoff),
    select: { id: true },
    take: limit,
  });

  if (abandoned.length === 0) {
    return { scanned: 0, writtenOff: 0, failed: 0 };
  }

  // Per-event tx: the PENDING→FAILED claim (CAS — a side-charge that paid
  // (→CHARGED) between the read and here matches zero rows) and the basePaise
  // restore (#812 §P0) must land together. chargeFailureReason makes the
  // silent write-off auditable (#779 §A) — the 14d timeout cron distinguishes
  // its own FAILs via chargeTimedOutAt.
  let failed = 0;
  const receivables: string[] = [];
  const errors: Array<{ overageEventId: string; error: string }> = [];
  for (const a of abandoned) {
    if (signal.aborted) break;
    let outcome: Awaited<ReturnType<typeof restoreOverageBaseCarve>> | null;
    try {
      outcome = await prisma.$transaction(async (tx) => {
        const moved = await transitionOverage(tx, { id: a.id }, "FAILED", {
          chargeFailureReason: `Payment not started within ${ageDays} days`,
        });
        if (moved === 0) return null;
        // FAILing the side-charge means the member never pays basePaise — give
        // it back to what the org is billed so the next rollup carries it.
        return restoreOverageBaseCarve(tx, { overageEventId: a.id });
      });
    } catch (err) {
      errors.push({
        overageEventId: a.id,
        error: err instanceof Error ? err.message : String(err),
      });
      continue;
    }
    if (outcome === null) continue;
    failed += 1;
    if (outcome === "receivable") receivables.push(a.id);
  }
  if (receivables.length > 0 || errors.length > 0) {
    await recordSystemErrorSafe({
      organizationId: null,
      category: "OVERAGE",
      summary: `sweep-abandoned-overage-charges: ${receivables.length} abandoned overage(s) booked as ORG_RECEIVABLE (wallet short of the base), ${errors.length} row(s) failed and stay PENDING`,
      err: new Error("OVERAGE_SWEEP_RUN_NEEDS_FINANCE"),
      context: { receivableOverageEventIds: receivables, errors },
    });
  }

  console.log(
    `🧹 Failed ${failed} abandoned CHARGE_MEMBER overage charge(s) — circuit-breaker ceiling freed`,
  );
  return {
    scanned: abandoned.length,
    writtenOff: failed,
    failed: errors.length,
  };
}
