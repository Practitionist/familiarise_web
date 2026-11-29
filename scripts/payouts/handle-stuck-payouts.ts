/**
 * Stuck Payouts Handler - Core Logic
 *
 * Handles payouts stuck in PROCESSING status for too long.
 * Queries payment gateways to get actual status and updates DB.
 * Retries a payout the gateway never received up to
 * PAYOUT_CONSTANTS.MAX_RETRY_ATTEMPTS attempts, then fails it.
 *
 * This catches cases where:
 * - Payout webhook was missed or delayed
 * - Gateway processed but DB update failed
 * - Network timeout during payout processing
 *
 * Driven by the `/api/cleanup/handle-stuck-payouts` twin with a per-model
 * `limit` and the request's `startedAt`; each cohort rotates on
 * `lastReconciledAt` (see reconcile-cursor.ts).
 */

import prisma, { type PrismaLike } from "../../lib/prisma";
import {
  PayoutStatus,
  PaymentGateway,
  EarningStatus,
  type Prisma,
} from "@prisma/client";
import { withCronLock, LONG_JOB_TTL_MS } from "@/lib/cron/with-cron-lock";
import {
  recordSystemError,
  recordSystemEvent,
} from "@/lib/enterprise/system-events";
import {
  applyOrgGatewayStatus,
  failOrgPayoutNeverSent,
  handlePayoutWebhook,
  retryStagedOrgPayout,
} from "@/lib/payments/payouts";
import {
  retryCeilingReached,
  retryCeilingReason,
} from "@/lib/payments/payouts/shared-lifecycle";
import { retryStagedConsultantPayout } from "@/lib/payments/payouts/payout-service";
import { resolveRazorpayXCredentials } from "@/lib/payments/payouts/razorpay-payouts";
import { releaseClawbackRecovery } from "@/lib/payments/payouts/clawback-recovery";
import {
  type PayoutLookup,
  WEBHOOK_STATUS_MAP,
  getRazorpayPayoutStatus,
  findRazorpayPayoutByReference,
  mapGatewayStatus,
} from "@/lib/payments/payouts/payout-gateway-lookup";
import {
  DEFAULT_RECONCILE_LIMIT,
  LEAST_RECENTLY_RECONCILED,
  pollInRotation,
  stampConsultantPayoutsReconciled,
  stampOrgPayoutsReconciled,
} from "@/lib/payments/payouts/reconcile-cursor";
import { startDeadline } from "@/lib/cron/run-deadline";
import {
  createRunFailureReporter,
  type RunFailureReporter,
} from "@/lib/observability/run-failures";

// Consider payouts stuck if in PROCESSING for more than 24 hours
const STUCK_THRESHOLD_HOURS = 24;

/**
 * A status read that proves nothing (an id the gateway does not know, or an
 * error) leaves the payout where it is with its earnings linked: a wrong key
 * or a gateway fault answers the same way while the money may have moved.
 */
const STATUS_READ_HELD = "payout.status-read-held";

export interface StuckPayoutsResult {
  success: boolean;
  totalProcessed: number;
  reconciledCount: number;
  retriedCount: number;
  failedCount: number;
  skippedCount: number;
  /** Payouts left PROCESSING because the gateway does not know their id. */
  held: string[];
  errors: string[];
  timestamp: string;
}

/** PROCESSING past the stuck threshold; the same predicate on both payout tables. */
function stuckPayoutWhere(stuckThreshold: Date) {
  return {
    status: PayoutStatus.PROCESSING,
    updatedAt: { lt: stuckThreshold },
  } satisfies Prisma.ConsultantPayoutWhereInput &
    Prisma.OrganizationPayoutWhereInput;
}

/** True when either payout table holds a stuck PROCESSING row. */
export async function hasStuckPayoutWork(
  db: PrismaLike,
  now: Date,
  outOfTime: () => boolean,
): Promise<boolean> {
  const stuckThreshold = new Date(
    now.getTime() - STUCK_THRESHOLD_HOURS * 60 * 60 * 1000,
  );
  if (outOfTime()) return true;
  const consultant = await db.consultantPayout.findFirst({
    where: stuckPayoutWhere(stuckThreshold),
    select: { id: true },
  });
  if (consultant) return true;
  if (outOfTime()) return true;
  const org = await db.organizationPayout.findFirst({
    where: stuckPayoutWhere(stuckThreshold),
    select: { id: true },
  });
  return org !== null;
}

/**
 * Find and handle stuck payouts
 */
// Fail-closed: money state must not double-run unlocked. A permanent failure or
// a crash also lands in SystemEvent, because it means someone is not being paid.
export async function handleStuckPayouts(
  opts: { limit?: number; startedAt?: number } = {},
): Promise<StuckPayoutsResult> {
  const limit = opts.limit ?? DEFAULT_RECONCILE_LIMIT;
  const pastDeadline = startDeadline(opts.startedAt);
  return withCronLock(
    "handle-stuck-payouts",
    { failMode: "closed", ttlMs: LONG_JOB_TTL_MS },
    async () => {
      try {
        const result = await handleStuckPayoutsUnlocked(limit, pastDeadline);
        if (result.failedCount > 0 || !result.success) {
          await recordSystemEvent({
            category: "PAYOUT",
            severity: "ERROR",
            message: `Stuck-payout handler: ${result.failedCount} permanently failed, success=${result.success}`,
            context: {
              totalProcessed: result.totalProcessed,
              failedCount: result.failedCount,
              retriedCount: result.retriedCount,
              errors: result.errors,
            },
          });
        }
        return result;
      } catch (error) {
        await recordSystemError({
          category: "PAYOUT",
          summary: "Stuck-payout handler crashed",
          err: error,
        });
        throw error;
      }
    },
  );
}

async function handleStuckPayoutsUnlocked(
  limit: number,
  pastDeadline: () => boolean,
): Promise<StuckPayoutsResult> {
  const errors: string[] = [];
  let reconciledCount = 0;
  let retriedCount = 0;
  let failedCount = 0;
  let skippedCount = 0;
  const held: string[] = [];
  const failures = createRunFailureReporter("payments");

  const stuckThreshold = new Date(
    Date.now() - STUCK_THRESHOLD_HOURS * 60 * 60 * 1000,
  );

  // Find payouts stuck in PROCESSING for too long
  const stuckPayouts = await prisma.consultantPayout.findMany({
    where: stuckPayoutWhere(stuckThreshold),
    include: {
      consultantProfile: {
        include: {
          user: { select: { name: true, email: true } },
        },
      },
    },
    orderBy: [LEAST_RECENTLY_RECONCILED, { updatedAt: "asc" }],
    take: limit,
  });

  // #1407 — the pre-flight gate has to test the credentials the lookup will
  // actually send, or it reports "configured" and every lookup still 401s.
  const razorpayXCredentials = resolveRazorpayXCredentials();
  const razorpayConfigured = !!(
    razorpayXCredentials.keyId && razorpayXCredentials.keySecret
  );
  if (!razorpayConfigured) {
    console.warn(
      "⚠️ Razorpay credentials not configured — Razorpay records will be skipped",
    );
  }

  console.log(
    `Found ${stuckPayouts.length} payouts stuck in PROCESSING for >${STUCK_THRESHOLD_HOURS}h`,
  );

  const consultantStarted = await pollInRotation(
    stuckPayouts,
    stampConsultantPayoutsReconciled,
    pastDeadline,
    (payout, err) =>
      errors.push(
        `Payout ${payout.id}: ${err instanceof Error ? err.message : String(err)}`,
      ),
    async (payout) => {
      console.log(
        `\nProcessing stuck payout ${payout.id} for ${payout.consultantProfile.user.name || "Unknown"}`,
      );
      console.log(
        `   Amount: ${payout.currency} ${(payout.amount / 100).toFixed(2)}`,
      );
      console.log(`   Provider: ${payout.provider}`);
      console.log(
        `   Provider Payout ID: ${payout.providerPayoutId || "none"}`,
      );
      console.log(`   Last updated: ${payout.updatedAt.toISOString()}`);
      console.log(`   Retry count: ${payout.retryCount}`);

      let providerPayoutId = payout.providerPayoutId;
      if (!providerPayoutId) {
        // #1846 N1 — no provider id does NOT mean "never sent": a submit whose
        // reply timed out leaves exactly this row, and the transfer may exist.
        // Ask the gateway by reference id (our row id) before resubmitting or
        // failing. Only "none" makes either safe; a found payout is stamped and
        // settled below like any other.
        if (payout.provider !== PaymentGateway.RAZORPAY) {
          // Only RazorpayX has a reference lookup; resubmitting any other
          // provider's payout could pay twice, so an operator settles these.
          skippedCount++;
          errors.push(
            `Payout ${payout.id}: ${payout.provider} payout with no provider id needs manual review`,
          );
          return;
        }
        if (!razorpayConfigured) {
          console.log(`   Skipping - Razorpay credentials not configured`);
          skippedCount++;
          return;
        }
        const ref = await findRazorpayPayoutByReference(payout.id);
        if (ref.kind === "gateway_error" || ref.kind === "ambiguous") {
          errors.push(
            `Payout ${payout.id}: reference lookup ${ref.kind} (${ref.detail})`,
          );
          if (ref.kind === "ambiguous") {
            failures.add(
              "handle-stuck-payouts.ambiguous-reference",
              new Error(
                "handle-stuck-payouts: several gateway payouts share one reference",
              ),
              { payoutId: payout.id, detail: ref.detail },
              { level: "error" },
            );
          }
          return;
        }
        if (ref.kind === "found") {
          await prisma.consultantPayout.updateMany({
            where: { id: payout.id, providerPayoutId: null },
            data: { providerPayoutId: ref.providerPayoutId },
          });
          console.log(
            `   Gateway holds ${ref.providerPayoutId} for this reference - settling it`,
          );
          providerPayoutId = ref.providerPayoutId;
        }
      }

      if (!providerPayoutId) {
        console.log(`   Gateway holds no payout for this reference`);

        // A re-arm that would reach the ceiling fails instead, so the disbursement run never strands it APPROVED.
        if (retryCeilingReached(payout.retryCount)) {
          // #1205-triage — CAS the terminal flip inside the same tx as the
          // earnings release: without the PROCESSING guard, a concurrently
          // completing gateway webhook could be overwritten by this FAILED.
          const cas = await prisma.$transaction(async (tx) => {
            // Only the confirmed "none" releases earnings: a gateway id bound meanwhile means a payout exists.
            const claimed = await tx.consultantPayout.updateMany({
              where: {
                id: payout.id,
                status: PayoutStatus.PROCESSING,
                providerPayoutId: null,
              },
              data: {
                status: PayoutStatus.FAILED,
                failureReason:
                  "Payout never sent to gateway after multiple attempts",
                // The TDS outcome is staged before submission (#1846 N1); a
                // payout that never left withheld nothing.
                tdsDeducted: 0,
                netAmount: null,
                tdsRateAppliedBps: null,
                tdsFinancialYear: null,
                tdsCatchUpFy: null,
                tdsCarryPaise: 0,
                tdsCreditPaise: 0,
              },
            });
            if (claimed.count === 0) return { released: 0, claimed: false };
            const released = await tx.consultantEarnings.updateMany({
              where: { payoutId: payout.id, status: EarningStatus.BATCHED },
              data: {
                payoutId: null,
                status: EarningStatus.READY,
                releasedFromPayoutId: payout.id,
              },
            });
            await releaseClawbackRecovery(tx, payout.id);
            return { released: released.count, claimed: true };
          });
          if (!cas.claimed) {
            skippedCount++;
            console.log(
              `   Skipped — payout left PROCESSING concurrently (webhook won)`,
            );
          } else {
            failedCount++;
            console.log(
              `   Marked as permanently FAILED (max retries reached); released ${cas.released} earning(s)`,
            );
          }
        } else if (payout.netAmount !== null) {
          // A staged payout is sent again in place, through the send gate; it never returns to APPROVED.
          const retry = await retryStagedConsultantPayout(payout.id);
          console.log(`   Retry in place: ${retry.kind}`);
          if (retry.kind === "sent" || retry.kind === "completed") {
            retriedCount++;
          } else if (retry.kind === "failed") {
            failedCount++;
          } else if (retry.kind === "moved") {
            skippedCount++;
          } else {
            skippedCount++;
            // A gate hold lifts on its own; a changed account or an unknown send outcome needs a person.
            const gateLifts =
              retry.hold !== undefined && retry.hold !== "DESTINATION_CHANGED";
            if (!gateLifts) {
              failures.add(
                "payout.retry-held",
                new Error("A staged payout's retry was held"),
                {
                  payoutId: payout.id,
                  retryCount: payout.retryCount,
                  reason: retry.reason,
                },
                { level: "error" },
              );
            }
          }
        } else {
          // Claimed but never staged, so nothing was ever sent: back to APPROVED for
          // the disbursement run. A CAS, because a concurrent run or a webhook can
          // move the row while this job is out on the gateway.
          const reset = await prisma.consultantPayout.updateMany({
            where: {
              id: payout.id,
              status: PayoutStatus.PROCESSING,
              providerPayoutId: null,
            },
            data: {
              status: PayoutStatus.APPROVED,
              retryCount: { increment: 1 },
            },
          });
          if (reset.count === 0) {
            // Whoever moved it owns the row now — never re-arm it from here.
            skippedCount++;
            console.log(
              `   Skipped — raced: a concurrent process-payouts run or payout webhook moved it`,
            );
          } else {
            retriedCount++;
            console.log(
              `   Reset to APPROVED for retry (attempt ${payout.retryCount + 1})`,
            );
          }
        }
        return;
      }

      // Query gateway for actual status
      let lookup: PayoutLookup | null = null;

      if (payout.provider === PaymentGateway.RAZORPAY) {
        if (!razorpayConfigured) {
          console.log(`   Skipping - Razorpay credentials not configured`);
          skippedCount++;
          return;
        }
        lookup = await getRazorpayPayoutStatus(providerPayoutId);
      }

      if (lookup?.kind === "unknown_id") {
        console.warn(
          `   Gateway does not know ${providerPayoutId} (${lookup.detail}) - holding`,
        );
        held.push(payout.id);
        failures.add(
          STATUS_READ_HELD,
          new Error("A payout's gateway id is unknown to the gateway; held"),
          { payoutId: payout.id, providerPayoutId, detail: lookup.detail },
          { level: "error" },
        );
        return;
      }

      if (!lookup || lookup.kind === "gateway_error") {
        console.log(`   Could not get status from gateway - skipping`);
        const detailSuffix = lookup ? ` (${lookup.detail})` : "";
        errors.push(
          `Payout ${payout.id}: Could not query gateway status${detailSuffix}`,
        );
        return;
      }

      const gatewayStatus = lookup;

      console.log(`   Gateway status: ${gatewayStatus.status}`);

      // Map gateway status to our status
      const mappedStatus = mapGatewayStatus(
        payout.provider,
        gatewayStatus.status,
      );

      if (!mappedStatus) {
        console.log(
          `   Unknown gateway status: ${gatewayStatus.status} - skipping`,
        );
        errors.push(
          `Payout ${payout.id}: Unknown gateway status ${gatewayStatus.status}`,
        );
        return;
      }

      // Update if status changed
      if (mappedStatus !== payout.status) {
        // PM-15 — the old inline `status=COMPLETED` + `earnings PAID` flip
        // bypassed the canonical webhook handler, so on this reconcile path TDS
        // was never recorded, the payout ledger postings (the revenue/payable
        // counters) never ran, and the gateway UTR was dropped. Delegate the
        // full money recording to handlePayoutWebhook, the same engine the live
        // webhook uses. It claims `status notIn [COMPLETED, CANCELLED]`, so it is
        // idempotent against a live webhook racing this reconcile — whichever
        // fires first wins and the other no-ops. The UTR persists only on the
        // COMPLETED branch inside the handler.
        const webhookStatus = WEBHOOK_STATUS_MAP[mappedStatus];
        if (!webhookStatus) {
          // mapGatewayStatus only yields COMPLETED/PROCESSING/FAILED/CANCELLED,
          // so this is unreachable; keep it explicit rather than silently drop.
          console.log(`   No webhook mapping for ${mappedStatus} - skipping`);
          return;
        }

        await handlePayoutWebhook(
          payout.provider,
          providerPayoutId,
          webhookStatus,
          mappedStatus === PayoutStatus.FAILED
            ? gatewayStatus.failureMessage || gatewayStatus.failureReason
            : undefined,
          gatewayStatus.utr,
        );

        console.log(
          `   Reconciled via webhook handler: ${payout.status} → ${mappedStatus}`,
        );
        reconciledCount++;
      } else {
        console.log(`   Status unchanged (${mappedStatus})`);
      }
    },
  );

  const org = await handleStuckOrgPayouts(
    stuckThreshold,
    razorpayConfigured,
    limit,
    pastDeadline,
    failures,
  );
  reconciledCount += org.reconciled;
  retriedCount += org.retried;
  failedCount += org.failed;
  skippedCount += org.skipped;
  held.push(...org.held);
  errors.push(...org.errors);
  const totalProcessed = consultantStarted + org.processed;

  // Summary
  console.log("\n📊 Stuck Payouts Summary:");
  console.log(`   Total processed: ${totalProcessed}`);
  console.log(`   Reconciled: ${reconciledCount}`);
  console.log(`   Reset for retry: ${retriedCount}`);
  console.log(`   Permanently failed: ${failedCount}`);
  console.log(`   Skipped: ${skippedCount}`);

  console.log(`   Held (gateway does not know the id): ${held.length}`);

  failures.flush();

  return {
    success: errors.length === 0,
    totalProcessed,
    reconciledCount,
    retriedCount,
    failedCount,
    skippedCount,
    held,
    errors,
    timestamp: new Date().toISOString(),
  };
}

interface StuckOrgPayoutsRun {
  processed: number;
  reconciled: number;
  retried: number;
  failed: number;
  skipped: number;
  held: string[];
  errors: string[];
}

/**
 * The same rules for OrganizationPayout: a row with no gateway id is looked up
 * by reference id, and only a confirmed "gateway has none" retries it in place
 * through the send gate, or fails it at the retry ceiling.
 */
async function handleStuckOrgPayouts(
  stuckThreshold: Date,
  razorpayConfigured: boolean,
  limit: number,
  pastDeadline: () => boolean,
  failures: RunFailureReporter,
): Promise<StuckOrgPayoutsRun> {
  const run: StuckOrgPayoutsRun = {
    processed: 0,
    reconciled: 0,
    retried: 0,
    failed: 0,
    skipped: 0,
    held: [],
    errors: [],
  };
  const stuck = await prisma.organizationPayout.findMany({
    where: stuckPayoutWhere(stuckThreshold),
    select: { id: true, gatewayPayoutId: true, retryCount: true },
    orderBy: [LEAST_RECENTLY_RECONCILED, { updatedAt: "asc" }],
    take: limit,
  });
  if (stuck.length > 0 && !razorpayConfigured) {
    run.processed = stuck.length;
    run.skipped += stuck.length;
    return run;
  }

  // One row's failure is recorded and never blocks the rows behind it.
  run.processed = await pollInRotation(
    stuck,
    stampOrgPayoutsReconciled,
    pastDeadline,
    (payout, err) =>
      run.errors.push(
        `OrgPayout ${payout.id}: ${err instanceof Error ? err.message : String(err)}`,
      ),
    async (payout) => {
      try {
        await reconcileStuckOrgPayout(payout, run, failures);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        run.errors.push(`OrgPayout ${payout.id}: ${message}`);
      }
    },
  );
  return run;
}

async function reconcileStuckOrgPayout(
  payout: { id: string; gatewayPayoutId: string | null; retryCount: number },
  run: StuckOrgPayoutsRun,
  failures: RunFailureReporter,
): Promise<void> {
  let gatewayPayoutId = payout.gatewayPayoutId;
  if (!gatewayPayoutId) {
    const ref = await findRazorpayPayoutByReference(payout.id);
    if (ref.kind === "gateway_error" || ref.kind === "ambiguous") {
      run.errors.push(
        `OrgPayout ${payout.id}: reference lookup ${ref.kind} (${ref.detail})`,
      );
      return;
    }
    if (ref.kind === "none") {
      // The same ceiling and the same retry in place as the consultant rail.
      if (retryCeilingReached(payout.retryCount)) {
        const failed = await failOrgPayoutNeverSent(
          payout.id,
          retryCeilingReason(null),
        );
        if (failed.wasNoOp) run.skipped++;
        else run.failed++;
        return;
      }
      const retry = await retryStagedOrgPayout(payout.id);
      if (retry.kind === "sent" || retry.kind === "completed") {
        run.retried++;
      } else if (retry.kind === "failed") {
        run.failed++;
      } else if (retry.kind === "moved") {
        run.skipped++;
      } else {
        run.skipped++;
        // A gate hold lifts on its own; a changed account or an unknown send outcome needs a person.
        const gateLifts =
          retry.hold !== undefined && retry.hold !== "DESTINATION_CHANGED";
        if (!gateLifts) {
          failures.add(
            "payout.retry-held",
            new Error("A staged payout's retry was held"),
            {
              payoutId: payout.id,
              retryCount: payout.retryCount,
              reason: retry.reason,
            },
            { level: "error" },
          );
        }
      }
      return;
    }
    await prisma.organizationPayout.updateMany({
      where: { id: payout.id, gatewayPayoutId: null },
      data: { gatewayPayoutId: ref.providerPayoutId },
    });
    gatewayPayoutId = ref.providerPayoutId;
  }

  const lookup = await getRazorpayPayoutStatus(gatewayPayoutId);
  if (lookup.kind === "unknown_id") {
    run.held.push(payout.id);
    failures.add(
      STATUS_READ_HELD,
      new Error("A payout's gateway id is unknown to the gateway; held"),
      { payoutId: payout.id, gatewayPayoutId, detail: lookup.detail },
      { level: "error" },
    );
    return;
  }
  if (lookup.kind === "gateway_error") {
    run.errors.push(
      `OrgPayout ${payout.id}: Could not query gateway status (${lookup.detail})`,
    );
    return;
  }
  const moved = await applyOrgGatewayStatus(payout.id, {
    status: lookup.status,
    utr: lookup.utr,
    failureReason: lookup.failureMessage || lookup.failureReason,
  });
  if (moved) run.reconciled++;
}
