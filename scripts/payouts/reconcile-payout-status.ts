/**
 * Payout Status Reconciliation - Core Logic
 *
 * Reconciles payout status with RazorpayX.
 * Finds PENDING/PROCESSING payouts older than 48h and queries gateways for actual status.
 *
 * This catches cases where:
 * - Payout webhook was missed or delayed
 * - DB update failed after gateway processed payout
 * - Gateway status changed without webhook
 *
 * Driven by the `/api/cleanup/reconcile-payout-status` twin with a per-cohort
 * `limit` and the request's `startedAt`; every cohort rotates on
 * `lastReconciledAt` (see reconcile-cursor.ts).
 */

import prisma, { type PrismaLike } from "../../lib/prisma";
import { PayoutStatus, PaymentGateway, type Prisma } from "@prisma/client";
import { withCronLock, LONG_JOB_TTL_MS } from "@/lib/cron/with-cron-lock";
import {
  handlePayoutWebhook,
  markExpertPayoutReversed,
  markOrgPayoutReversed,
} from "@/lib/payments/payouts";
import { bookPayoutFee } from "@/lib/payments/ledger/payout-fee";
import { resolveRazorpayXCredentials } from "@/lib/payments/payouts/razorpay-payouts";
import {
  type PayoutLookup,
  getRazorpayPayoutStatus,
} from "@/lib/payments/payouts/payout-gateway-lookup";
import { recordStatusRead } from "@/lib/payments/payouts/gateway-payout-status";
import {
  EXPERT_STATUS_FOR_READ,
  classifyPayoutStatusRead,
  type PayoutStatusRead,
} from "@/lib/payments/payouts/shared-lifecycle";
import {
  DEFAULT_RECONCILE_LIMIT,
  LEAST_RECENTLY_RECONCILED,
  pollInRotation,
  stampExpertPayoutsReconciled,
  stampOrgPayoutsReconciled,
} from "@/lib/payments/payouts/reconcile-cursor";
import {
  startDeadline,
  startDeadlineShare,
  untilAborted,
} from "@/lib/cron/run-deadline";
import {
  createRunFailureReporter,
  type RunFailureReporter,
} from "@/lib/observability/run-failures";
import { SETTLEMENT_CURRENCY } from "@/lib/payments/settlement-currency";
import { noteUnknownFailureCode } from "@/lib/payments/payouts/payout-failure-class";

// Only reconcile payouts older than 48 hours (give webhooks time)
const MIN_AGE_HOURS = 48;

// Don't reconcile payouts older than 30 days
const MAX_AGE_DAYS = 30;

export interface PayoutReconciliationResult {
  success: boolean;
  totalProcessed: number;
  reconciledCount: number;
  completedCount: number;
  failedCount: number;
  skippedCount: number;
  /** Payouts left as they were because the gateway does not know their id. */
  held: string[];
  discrepancies: string[];
  errors: string[];
  timestamp: string;
}

/** COMPLETED payouts this recent are polled for a bank reversal. */
const COMPLETED_REVERSAL_WINDOW_MS = 14 * 24 * 60 * 60 * 1000;

/** Stale PENDING/PROCESSING expert payouts that carry a gateway reference. */
function stalePayoutWhere(
  minAge: Date,
  maxAge: Date,
): Prisma.ExpertPayoutWhereInput {
  return {
    status: { in: [PayoutStatus.PENDING, PayoutStatus.PROCESSING] },
    updatedAt: {
      lt: minAge,
      gte: maxAge,
    },
    providerPayoutId: { not: null },
  };
}

function recentCompletedPayoutWhere(
  cutoff: Date,
): Prisma.ExpertPayoutWhereInput {
  return {
    status: PayoutStatus.COMPLETED,
    providerPayoutId: { not: null },
    processedAt: { gte: cutoff },
  };
}

function recentCompletedOrgPayoutWhere(
  cutoff: Date,
): Prisma.OrganizationPayoutWhereInput {
  return {
    status: PayoutStatus.COMPLETED,
    paymentGateway: PaymentGateway.RAZORPAY,
    gatewayPayoutId: { not: null },
    processedAt: { gte: cutoff },
  };
}

/** True when the stale pass or either reversal pass has a payout to poll. */
export async function hasPayoutStatusReconcileWork(
  db: PrismaLike,
  now: Date,
  outOfTime: () => boolean,
): Promise<boolean> {
  const t = now.getTime();
  const reversalCutoff = new Date(t - COMPLETED_REVERSAL_WINDOW_MS);
  if (outOfTime()) return true;
  const expert = await db.expertPayout.findFirst({
    where: {
      OR: [
        stalePayoutWhere(
          new Date(t - MIN_AGE_HOURS * 60 * 60 * 1000),
          new Date(t - MAX_AGE_DAYS * 24 * 60 * 60 * 1000),
        ),
        recentCompletedPayoutWhere(reversalCutoff),
      ],
    },
    select: { id: true },
  });
  if (expert) return true;
  if (outOfTime()) return true;
  const org = await db.organizationPayout.findFirst({
    where: recentCompletedOrgPayoutWhere(reversalCutoff),
    select: { id: true },
  });
  return org !== null;
}

/**
 * Reconcile stale PENDING/PROCESSING payouts with gateway status
 */
// Fail-closed: money state must not double-run unlocked.
export async function reconcilePayoutStatus(
  opts: { limit?: number; startedAt?: number } = {},
): Promise<PayoutReconciliationResult> {
  const limit = opts.limit ?? DEFAULT_RECONCILE_LIMIT;
  const startedAt = opts.startedAt ?? Date.now();
  return withCronLock(
    "reconcile-payout-status",
    { failMode: "closed", ttlMs: LONG_JOB_TTL_MS },
    ({ signal }) => reconcilePayoutStatusUnlocked(limit, startedAt, signal),
  );
}

/** A completed payout whose reversal check could not run is left as it is and surfaced, never silently skipped. */
function noteUncheckedCompletedPayout(
  read: PayoutStatusRead,
  payoutId: string,
  out: { held: string[]; errors: string[]; failures: RunFailureReporter },
): void {
  if (read.kind !== "HOLD") return;
  if (read.why === "OTHER_DEBIT_ACCOUNT") {
    noteOtherDebitAccount(payoutId, read.detail, out);
    return;
  }
  if (read.why !== "UNKNOWN_ID") {
    out.errors.push(
      `Completed payout check could not read ${payoutId}: ${read.detail}`,
    );
    return;
  }
  out.held.push(payoutId);
  out.failures.add(
    "payout.status-read-held",
    new Error("A payout's gateway id is unknown to the gateway; held"),
    { payoutId, detail: read.detail, completed: true },
    { level: "error" },
  );
}

/** A payout sent under another debit account, or one that recorded none, is not read here: it is held and reported once per run. */
function noteOtherDebitAccount(
  payoutId: string,
  detail: string,
  out: { held: string[]; failures: RunFailureReporter },
): void {
  out.held.push(payoutId);
  out.failures.add(
    "payout.read-under-other-debit-account",
    new Error(
      "A payout's status is not read under a debit account other than the one its first send recorded; held",
    ),
    { payoutId, detail },
    { level: "error" },
  );
}

async function reconcilePayoutStatusUnlocked(
  limit: number,
  startedAt: number,
  signal: AbortSignal,
): Promise<PayoutReconciliationResult> {
  // Held payouts stay in the stale cohort, so it stops starting rows at half the run's budget:
  // the completed-payout reversal checks always get the rest.
  const staleDeadline = untilAborted(
    startDeadlineShare(0.5, startedAt),
    signal,
  );
  const pastDeadline = untilAborted(startDeadline(startedAt), signal);
  const errors: string[] = [];
  const discrepancies: string[] = [];
  let reconciledCount = 0;
  let completedCount = 0;
  let failedCount = 0;
  let skippedCount = 0;
  const held: string[] = [];
  const failures = createRunFailureReporter("payments");

  const minAge = new Date(Date.now() - MIN_AGE_HOURS * 60 * 60 * 1000);
  const maxAge = new Date(Date.now() - MAX_AGE_DAYS * 24 * 60 * 60 * 1000);

  // Find stale PENDING or PROCESSING payouts
  const stalePayouts = await prisma.expertPayout.findMany({
    where: stalePayoutWhere(minAge, maxAge),
    include: {
      expertProfile: {
        include: {
          user: { select: { email: true, name: true } },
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
    `Found ${stalePayouts.length} stale PENDING/PROCESSING payouts to reconcile`,
  );

  const staleStarted = await pollInRotation(
    stalePayouts,
    stampExpertPayoutsReconciled,
    staleDeadline,
    (payout, err) =>
      errors.push(
        `Payout ${payout.id}: ${err instanceof Error ? err.message : String(err)}`,
      ),
    async (payout) => {
      console.log(`\nReconciling payout ${payout.id}`);
      console.log(`   Provider: ${payout.provider}`);
      console.log(`   Provider Payout ID: ${payout.providerPayoutId}`);
      console.log(`   Current Status: ${payout.status}`);
      console.log(`   Expert: ${payout.expertProfile.user.name || "Unknown"}`);
      console.log(
        `   Amount: ${SETTLEMENT_CURRENCY} ${(payout.amountPaise / 100).toFixed(2)}`,
      );
      console.log(`   Last updated: ${payout.updatedAt.toISOString()}`);

      // Skip if no provider payout ID
      if (!payout.providerPayoutId) {
        console.log(`   Skipping - no provider payout ID`);
        skippedCount++;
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
        lookup = await getRazorpayPayoutStatus(payout.providerPayoutId, payout);
      } else {
        console.log(`   Skipping - unsupported gateway: ${payout.provider}`);
        skippedCount++;
        return;
      }

      if (lookup?.kind === "other_debit_account") {
        noteOtherDebitAccount(payout.id, lookup.detail, { held, failures });
        skippedCount++;
        return;
      }
      await recordStatusRead({ rail: "expert", id: payout.id }, lookup, (err) =>
        failures.add(
          "payout.gateway-status-unrecorded",
          err,
          { payoutId: payout.id },
          {
            level: "warning",
          },
        ),
      );
      // An id the gateway does not know proves nothing about the money: the row stays as it is.
      const read = lookup ? classifyPayoutStatusRead(lookup) : null;
      if (read?.kind === "HOLD" && read.why === "UNKNOWN_ID") {
        console.warn(
          `   Gateway does not know ${payout.providerPayoutId} (${read.detail}) - holding`,
        );
        held.push(payout.id);
        failures.add(
          "payout.status-read-held",
          new Error("A payout's gateway id is unknown to the gateway; held"),
          {
            payoutId: payout.id,
            providerPayoutId: payout.providerPayoutId,
            detail: read.detail,
          },
          { level: "error" },
        );
        return;
      }

      if (!read || read.kind === "HOLD") {
        console.log(`   The status read proved nothing - skipping`);
        if (read?.why !== "UNKNOWN_STATUS") {
          errors.push(
            `Payout ${payout.id}: Could not query gateway status${read ? ` (${read.detail})` : ""}`,
          );
        }
        skippedCount++;
        return;
      }

      const mappedStatus = EXPERT_STATUS_FOR_READ[read.kind];
      console.log(`   Gateway status: ${read.gatewayStatus}`);

      // Update if status changed
      if (mappedStatus !== payout.status) {
        const discrepancy = `Payout ${payout.id}: DB shows ${payout.status}, gateway shows ${read.gatewayStatus} (${mappedStatus})`;
        discrepancies.push(discrepancy);
        console.log(`   ⚠️ DISCREPANCY: ${discrepancy}`);

        // The webhook engine records the money for every transition and is idempotent against a live webhook.
        let failureReason: string | undefined;
        if (read.kind === "FAILED") {
          failureReason = read.gatewayReason || read.gatewayStatus;
        } else if (read.kind === "REVERSED") {
          failureReason = `gateway reversed pre-completion (net-zero round trip): ${read.gatewayReason || read.gatewayStatus}`;
        }
        const gatewayFailure =
          read.kind === "FAILED" || read.kind === "REVERSED"
            ? read.gatewayFailure
            : undefined;
        noteUnknownFailureCode(failures, payout.id, gatewayFailure);
        await handlePayoutWebhook(
          payout.provider,
          payout.providerPayoutId,
          mappedStatus,
          failureReason,
          read.kind === "COMPLETED" ? read.utr : undefined,
          undefined,
          gatewayFailure,
        );

        console.log(
          `   Reconciled via webhook handler: ${payout.status} → ${mappedStatus}`,
        );
        reconciledCount++;

        if (mappedStatus === PayoutStatus.COMPLETED) {
          completedCount++;
        } else if (mappedStatus === PayoutStatus.FAILED) {
          failedCount++;
          console.log(`   ⚠️ Payout failed - expert may need notification!`);
        }
      } else {
        console.log(`   Status unchanged (${mappedStatus})`);
      }
    },
  );

  const completedReversalCutoff = new Date(
    Date.now() - COMPLETED_REVERSAL_WINDOW_MS,
  );
  const recentCompletedPayouts = await prisma.expertPayout.findMany({
    where: recentCompletedPayoutWhere(completedReversalCutoff),
    select: {
      id: true,
      providerPayoutId: true,
      provider: true,
      debitAccountHash: true,
    },
    orderBy: [LEAST_RECENTLY_RECONCILED, { processedAt: "desc" }],
    take: limit,
  });

  await pollInRotation(
    recentCompletedPayouts,
    stampExpertPayoutsReconciled,
    pastDeadline,
    (completed, err) =>
      errors.push(
        `Completed payout check failed for ${completed.id}: ${err instanceof Error ? err.message : String(err)}`,
      ),
    async (completed) => {
      if (
        !completed.providerPayoutId ||
        completed.provider !== PaymentGateway.RAZORPAY
      ) {
        return;
      }
      try {
        const lookup = await getRazorpayPayoutStatus(
          completed.providerPayoutId,
          completed,
        );
        await recordStatusRead(
          { rail: "expert", id: completed.id },
          lookup,
          (err) =>
            failures.add(
              "payout.gateway-status-unrecorded",
              err,
              { payoutId: completed.id },
              {
                level: "warning",
              },
            ),
        );
        const read = classifyPayoutStatusRead(lookup);
        noteUncheckedCompletedPayout(read, completed.id, {
          held,
          errors,
          failures,
        });
        if (read.kind === "COMPLETED" && lookup.kind === "status") {
          await bookPayoutFee(completed.providerPayoutId, lookup.fee);
        } else if (read.kind === "REVERSED") {
          noteUnknownFailureCode(failures, completed.id, read.gatewayFailure);
          const rev = await markExpertPayoutReversed(
            completed.providerPayoutId,
            read.gatewayReason ||
              "Bank reversal detected during payout reconciliation",
            undefined,
            read.gatewayFailure,
          );
          if (!rev.wasNoOp) {
            reconciledCount++;
            failedCount++;
            discrepancies.push(
              `Completed payout ${completed.id} (${completed.providerPayoutId}) reversed at gateway`,
            );
          }
        }
      } catch (err) {
        errors.push(
          `Completed payout check failed for ${completed.id}: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    },
  );

  const recentCompletedOrgPayouts = await prisma.organizationPayout.findMany({
    where: recentCompletedOrgPayoutWhere(completedReversalCutoff),
    select: {
      id: true,
      gatewayPayoutId: true,
      debitAccountHash: true,
    },
    orderBy: [LEAST_RECENTLY_RECONCILED, { processedAt: "desc" }],
    take: limit,
  });

  await pollInRotation(
    recentCompletedOrgPayouts,
    stampOrgPayoutsReconciled,
    pastDeadline,
    (orgCompleted, err) =>
      errors.push(
        `Completed org payout check failed for ${orgCompleted.id}: ${err instanceof Error ? err.message : String(err)}`,
      ),
    async (orgCompleted) => {
      if (!orgCompleted.gatewayPayoutId) return;
      try {
        const lookup = await getRazorpayPayoutStatus(
          orgCompleted.gatewayPayoutId,
          orgCompleted,
        );
        await recordStatusRead(
          { rail: "org", id: orgCompleted.id },
          lookup,
          (err) =>
            failures.add(
              "payout.gateway-status-unrecorded",
              err,
              { payoutId: orgCompleted.id },
              {
                level: "warning",
              },
            ),
        );
        const read = classifyPayoutStatusRead(lookup);
        noteUncheckedCompletedPayout(read, orgCompleted.id, {
          held,
          errors,
          failures,
        });
        if (read.kind === "COMPLETED" && lookup.kind === "status") {
          await bookPayoutFee(orgCompleted.gatewayPayoutId, lookup.fee);
        } else if (read.kind === "REVERSED") {
          const rev = await markOrgPayoutReversed(
            orgCompleted.id,
            read.gatewayReason ||
              "Bank reversal detected during payout reconciliation",
          );
          if (!rev.wasNoOp) {
            reconciledCount++;
            failedCount++;
            discrepancies.push(
              `Completed org payout ${orgCompleted.id} (${orgCompleted.gatewayPayoutId}) reversed at gateway`,
            );
          }
        }
      } catch (err) {
        errors.push(
          `Completed org payout check failed for ${orgCompleted.id}: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    },
  );

  // Summary
  console.log("\n📊 Payout Reconciliation Summary:");
  console.log(`   Total processed: ${staleStarted}`);
  console.log(`   Reconciled (status changed): ${reconciledCount}`);
  console.log(`   Completed payouts found: ${completedCount}`);
  console.log(`   Failed payouts found: ${failedCount}`);
  console.log(`   Skipped: ${skippedCount}`);
  console.log(`   Discrepancies found: ${discrepancies.length}`);

  if (discrepancies.length > 0) {
    console.log("\n⚠️ DISCREPANCIES DETECTED:");
    discrepancies.forEach((d) => console.log(`   - ${d}`));
  }

  console.log(`   Held (gateway does not know the id): ${held.length}`);
  failures.flush();

  return {
    success: errors.length === 0,
    totalProcessed: staleStarted,
    reconciledCount,
    completedCount,
    failedCount,
    skippedCount,
    discrepancies,
    held,
    errors,
    timestamp: new Date().toISOString(),
  };
}
