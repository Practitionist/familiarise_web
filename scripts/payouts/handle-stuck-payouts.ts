/**
 * Stuck Payouts Handler - Core Logic
 *
 * Handles payouts stuck in PROCESSING status for too long.
 * Queries payment gateways to get actual status and updates DB.
 * Retries a staged payout the gateway never received up to
 * PAYOUT_CONSTANTS.MAX_RETRY_ATTEMPTS sends, then parks it for an operator
 * (`needsReconciliationAt`). A parked payout is never in a page this job
 * takes: nothing is looked up, sent, re-armed or failed for it.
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
import { PayoutStatus, PaymentGateway, type Prisma } from "@prisma/client";
import {
  withCronLock,
  readJobCheckpoint,
  LONG_JOB_TTL_MS,
} from "@/lib/cron/with-cron-lock";
import {
  recordSystemError,
  recordSystemEvent,
} from "@/lib/enterprise/system-events";
import {
  applyOrgGatewayStatus,
  handlePayoutWebhook,
  parkOrgPayoutForOperator,
  retryStagedOrgPayout,
} from "@/lib/payments/payouts";
import {
  type StagedPayoutRetry,
  NOT_PARKED,
  CONSULTANT_STATUS_FOR_READ,
  classifyPayoutStatusRead,
  retryCeilingReached,
  retryCeilingReason,
} from "@/lib/payments/payouts/shared-lifecycle";
import {
  failConsultantPayoutNeverSent,
  parkConsultantPayoutForOperator,
  retryStagedConsultantPayout,
} from "@/lib/payments/payouts/payout-service";
import {
  debitAccountFingerprint,
  resolveRazorpayXCredentials,
} from "@/lib/payments/payouts/razorpay-payouts";
import {
  type OtherDebitAccount,
  type PayoutLookup,
  getRazorpayPayoutStatus,
  findRazorpayPayoutByReference,
} from "@/lib/payments/payouts/payout-gateway-lookup";
import { recordStatusRead } from "@/lib/payments/payouts/gateway-payout-status";
import {
  DEFAULT_RECONCILE_LIMIT,
  LEAST_RECENTLY_RECONCILED,
  pollInRotation,
  stampConsultantPayoutsReconciled,
  stampOrgPayoutsReconciled,
} from "@/lib/payments/payouts/reconcile-cursor";
import {
  SWEEP_START_DEADLINE_MS,
  startDeadline,
  startDeadlineShare,
  untilAborted,
  type RunDeadline,
} from "@/lib/cron/run-deadline";
import {
  createRunFailureReporter,
  type RunFailureReporter,
} from "@/lib/observability/run-failures";
import { SETTLEMENT_CURRENCY } from "@/lib/payments/settlement-currency";
import { noteUnknownFailureCode } from "@/lib/payments/payouts/payout-failure-class";
import { istDayWindow } from "@/lib/payments/payouts/payout-controls";
import { formatNotificationMoney } from "@/lib/novu/humanize";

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
  /** Payouts that may have been sent and wait for an operator; this job neither sends nor fails them. */
  parked: string[];
  errors: string[];
  timestamp: string;
  /** The configured debit account's fingerprint once every payout that records none is parked; the stored one while any is left. */
  checkpoint: string | null;
  /** Staged payouts admitted to the daily caps on an earlier IST day that this run sent; they count on that day, not today. */
  notice: string | null;
}

const JOB_NAME = "handle-stuck-payouts";

/** The most staged payouts one run parks per rail after a debit-account change; more wait for the next run. */
const DEBIT_CHANGE_PAGE = 200;

/** Why the debit account a staged payout was sent from cannot be taken to be the one configured now. */
type DebitAccountDoubt =
  /** Another account's fingerprint is on record: every staged payout, however fresh, may be from it. */
  | { cause: "DEBIT_ACCOUNT_CHANGED" }
  /** No fingerprint is on record: a payout staged before this run began was sent from an account nobody recorded. */
  | { cause: "DEBIT_ACCOUNT_UNVERIFIED"; runStartedAt: Date };

const DEBIT_DOUBT_DETAIL = {
  DEBIT_ACCOUNT_CHANGED:
    "the RazorpayX debit account changed after this payout was first sent; a lookup or a retry under the new account proves nothing",
  DEBIT_ACCOUNT_UNVERIFIED:
    "no RazorpayX debit account was on record when this payout was first sent; a lookup or a retry under the account configured now proves nothing",
} as const;

/**
 * The backstop for payouts staged before the first send recorded its debit
 * account: on a changed or missing fingerprint, every unparked one with no
 * gateway id the doubt covers is parked early. `remaining` is true while any is left.
 */
async function parkPayoutsOfDoubtfulDebitAccount(
  doubt: DebitAccountDoubt,
  pastDeadline: () => boolean,
): Promise<{ parked: string[]; remaining: boolean }> {
  const detail = DEBIT_DOUBT_DETAIL[doubt.cause];
  const staged =
    doubt.cause === "DEBIT_ACCOUNT_UNVERIFIED"
      ? {
          OR: [
            { tdsDeductedAt: null },
            { tdsDeductedAt: { lt: doubt.runStartedAt } },
          ],
        }
      : {};
  const [consultant, org] = [
    await prisma.expertPayout.findMany({
      where: {
        status: PayoutStatus.PROCESSING,
        providerPayoutId: null,
        netAmountPaise: { not: null },
        debitAccountHash: null,
        ...NOT_PARKED,
        ...staged,
      },
      select: { id: true },
      orderBy: { updatedAt: "asc" },
      take: DEBIT_CHANGE_PAGE,
    }),
    await prisma.organizationPayout.findMany({
      where: {
        status: PayoutStatus.PROCESSING,
        gatewayPayoutId: null,
        debitAccountHash: null,
        ...NOT_PARKED,
        ...staged,
      },
      select: { id: true },
      orderBy: { updatedAt: "asc" },
      take: DEBIT_CHANGE_PAGE,
    }),
  ];
  const todo = [
    ...consultant.map((p) => ({ ...p, park: parkConsultantPayoutForOperator })),
    ...org.map((p) => ({ ...p, park: parkOrgPayoutForOperator })),
  ];
  const parked: string[] = [];
  let done = 0;
  for (const payout of todo) {
    if (pastDeadline()) break;
    const out = await payout.park(payout.id, doubt.cause, detail);
    if (out === "parked") parked.push(payout.id);
    done += 1;
  }
  return {
    parked,
    remaining:
      done < todo.length ||
      consultant.length === DEBIT_CHANGE_PAGE ||
      org.length === DEBIT_CHANGE_PAGE,
  };
}

/** Tallies one retry in place; the pass that parks a payout reports it, once. */
function noteRetry(
  retry: StagedPayoutRetry,
  payout: { id: string; retryCount: number },
  failures: RunFailureReporter,
): "retried" | "skipped" | "parked" {
  if (retry.kind === "sent" || retry.kind === "completed") return "retried";
  if (retry.kind === "parked") {
    if (retry.first) {
      failures.add(
        "payout.needs-reconciliation",
        new Error("A payout that may have been sent is parked for an operator"),
        {
          payoutId: payout.id,
          retryCount: payout.retryCount,
          cause: retry.cause,
        },
        { level: "error" },
      );
    }
    return "parked";
  }
  // A gate hold lifts on its own; an unknown send outcome is asked about again on the next run.
  if (retry.kind === "held" && retry.hold === undefined) {
    failures.add(
      "payout.retry-held",
      new Error("A staged payout's retry left its outcome unknown"),
      {
        payoutId: payout.id,
        retryCount: payout.retryCount,
        reason: retry.reason,
      },
      { level: "error" },
    );
  }
  return "skipped";
}

/** PROCESSING past the stuck threshold and not parked for a person; the same predicate on both payout tables. */
function stuckPayoutWhere(stuckThreshold: Date) {
  return {
    status: PayoutStatus.PROCESSING,
    updatedAt: { lt: stuckThreshold },
    ...NOT_PARKED,
  } satisfies Prisma.ExpertPayoutWhereInput &
    Prisma.OrganizationPayoutWhereInput;
}

/** True when either payout table holds a stuck PROCESSING row, or the configured debit account is not the one on record. */
export async function hasStuckPayoutWork(
  db: PrismaLike,
  now: Date,
  outOfTime: () => boolean,
): Promise<boolean> {
  const stuckThreshold = new Date(
    now.getTime() - STUCK_THRESHOLD_HOURS * 60 * 60 * 1000,
  );
  if (outOfTime()) return true;
  const consultant = await db.expertPayout.findFirst({
    where: stuckPayoutWhere(stuckThreshold),
    select: { id: true },
  });
  if (consultant) return true;
  if (outOfTime()) return true;
  const org = await db.organizationPayout.findFirst({
    where: stuckPayoutWhere(stuckThreshold),
    select: { id: true },
  });
  if (org) return true;
  // A run records the account, so the first payout to get stuck is not the first the job ever sees.
  const fingerprint = debitAccountFingerprint();
  if (!fingerprint) return false;
  if (outOfTime()) return true;
  return (await readJobCheckpoint(JOB_NAME, db)) !== fingerprint;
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
  const startedAt = opts.startedAt ?? Date.now();
  return withCronLock(
    "handle-stuck-payouts",
    { failMode: "closed", ttlMs: LONG_JOB_TTL_MS },
    async ({ signal }) => {
      try {
        const result = await handleStuckPayoutsUnlocked(
          limit,
          startedAt,
          signal,
        );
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

/** The job's cadence: the rails swap who goes first from one slot to the next. */
const RUN_SLOT_MS = 2 * 60 * 60 * 1000;

/** A row started at the last moment must be done this long after the run began, inside the ticker's abort. */
const RUN_END_MS = SWEEP_START_DEADLINE_MS + 5_000;

async function handleStuckPayoutsUnlocked(
  limit: number,
  startedAt: number,
  signal: AbortSignal,
): Promise<StuckPayoutsResult> {
  // Each rail has half of the run's start budget: the rail that goes first stops starting rows at the
  // half, the second runs to the end and so inherits what the first left. They alternate by run.
  const firstRail = untilAborted(startDeadlineShare(0.5, startedAt), signal);
  const secondRail = untilAborted(startDeadline(startedAt), signal);
  const orgFirst = Math.floor(startedAt / RUN_SLOT_MS) % 2 === 1;
  const runEndsAt = startedAt + RUN_END_MS;
  const errors: string[] = [];
  let reconciledCount = 0;
  let retriedCount = 0;
  const earlierDaySends = { count: 0, totalPaise: 0 };
  const todayStart = istDayWindow(new Date()).start;
  let failedCount = 0;
  let skippedCount = 0;
  const held: string[] = [];
  const parked: string[] = [];
  const failures = createRunFailureReporter("payments");

  // Each lookup and retry below requires the payout's own recorded debit account; this pass only parks early the ones that record none.
  const fingerprint = debitAccountFingerprint();
  const stored = await readJobCheckpoint(JOB_NAME);
  let checkpoint = fingerprint ?? stored;
  if (fingerprint && stored !== fingerprint) {
    const doubt: DebitAccountDoubt = stored
      ? { cause: "DEBIT_ACCOUNT_CHANGED" }
      : {
          cause: "DEBIT_ACCOUNT_UNVERIFIED",
          runStartedAt: new Date(startedAt),
        };
    const change = await parkPayoutsOfDoubtfulDebitAccount(doubt, secondRail);
    parked.push(...change.parked);
    // A first run with nothing staged only records the account: there is nothing to report.
    if (stored || change.parked.length > 0 || change.remaining) {
      failures.add(
        stored
          ? "payout.debit-account-changed"
          : "payout.debit-account-unverified",
        new Error(
          stored
            ? "The RazorpayX debit account changed; staged payouts that record no debit account are parked for an operator"
            : "No RazorpayX debit account was on record; payouts staged before this run that record none are parked for an operator",
        ),
        { parked: change.parked.length, remaining: change.remaining },
        { level: "error" },
      );
    }
    // The fingerprint on record is kept while any is left, so the next run parks the rest.
    if (change.remaining) {
      checkpoint = stored;
      errors.push(
        "Payouts that record no RazorpayX debit account are still being parked; the rest wait for the next run",
      );
    }
  }

  const stuckThreshold = new Date(
    Date.now() - STUCK_THRESHOLD_HOURS * 60 * 60 * 1000,
  );

  // Find payouts stuck in PROCESSING for too long
  const stuckPayouts = await prisma.expertPayout.findMany({
    where: stuckPayoutWhere(stuckThreshold),
    include: {
      expertProfile: {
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

  const orgRail = (pastDeadline: RunDeadline) =>
    handleStuckOrgPayouts(
      stuckThreshold,
      razorpayConfigured,
      limit,
      pastDeadline,
      runEndsAt,
      failures,
      signal,
    );
  const orgWentFirst = orgFirst ? await orgRail(firstRail) : null;

  const consultantStarted = await pollInRotation(
    stuckPayouts,
    stampConsultantPayoutsReconciled,
    orgFirst ? secondRail : firstRail,
    (payout, err) =>
      errors.push(
        `Payout ${payout.id}: ${err instanceof Error ? err.message : String(err)}`,
      ),
    async (payout) => {
      console.log(
        `\nProcessing stuck payout ${payout.id} for ${payout.expertProfile.user.name || "Unknown"}`,
      );
      console.log(
        `   Amount: ${SETTLEMENT_CURRENCY} ${(payout.amountPaise / 100).toFixed(2)}`,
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
        // Never staged means never sent, so it recorded no debit account to read under.
        const ref = await findRazorpayPayoutByReference(payout, {
          neverSent: payout.netAmountPaise === null,
        });
        // Whatever the lookup answered, the run that took the lease over decides this row.
        if (signal.aborted) {
          skippedCount++;
          return;
        }
        if (ref.kind === "other_debit_account") {
          const out = await parkConsultantPayoutForOperator(
            payout.id,
            ref.cause,
            ref.detail,
          );
          if (out === "moved") skippedCount++;
          else parked.push(payout.id);
          return;
        }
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
          await prisma.expertPayout.updateMany({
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

        if (payout.netAmountPaise !== null) {
          // Staged, so it may have been sent: sent again in place through the send gate, or parked for a person. Never failed here.
          const retry = await retryStagedConsultantPayout(payout.id, failures, {
            deadlineAt: runEndsAt,
            signal,
          });
          console.log(`   Retry in place: ${retry.kind}`);
          const outcome = noteRetry(retry, payout, failures);
          if (
            retry.kind === "sent" &&
            payout.tdsDeductedAt &&
            payout.tdsDeductedAt < todayStart
          ) {
            earlierDaySends.count += 1;
            earlierDaySends.totalPaise += payout.amountPaise;
          }
          if (outcome === "retried") retriedCount++;
          else if (outcome === "parked") parked.push(payout.id);
          else skippedCount++;
        } else if (retryCeilingReached(payout.retryCount)) {
          // Claimed but never staged, so nothing was ever sent: at the ceiling it fails and the expert is told.
          const failed = await failConsultantPayoutNeverSent(
            payout.id,
            retryCeilingReason(payout.failureReason),
          );
          if (!failed) {
            skippedCount++;
            console.log(
              `   Skipped — payout left PROCESSING concurrently (webhook won)`,
            );
          } else {
            failedCount++;
            console.log(
              `   Marked as permanently FAILED (max retries reached); earnings released`,
            );
          }
        } else {
          // Claimed but never staged, so nothing was ever sent: back to APPROVED for
          // the disbursement run. A CAS, because a concurrent run or a webhook can
          // move the row while this job is out on the gateway.
          const reset = await prisma.expertPayout.updateMany({
            where: {
              id: payout.id,
              status: PayoutStatus.PROCESSING,
              providerPayoutId: null,
              // Staged while the lookup was out means it may have been sent: never re-armed.
              netAmountPaise: null,
              ...NOT_PARKED,
            },
            // The re-armed payout no longer holds a place under the day's caps; its next claim takes one.
            data: {
              status: PayoutStatus.APPROVED,
              retryCount: { increment: 1 },
              dailyCapAdmittedAt: null,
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
        lookup = await getRazorpayPayoutStatus(providerPayoutId, payout);
      }
      if (lookup?.kind === "other_debit_account") {
        const out = await parkConsultantPayoutForOperator(
          payout.id,
          lookup.cause,
          lookup.detail,
        );
        if (out === "moved") skippedCount++;
        else parked.push(payout.id);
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

      const read = lookup ? classifyPayoutStatusRead(lookup) : null;
      if (read?.kind === "HOLD" && read.why === "UNKNOWN_ID") {
        console.warn(
          `   Gateway does not know ${providerPayoutId} (${read.detail}) - holding`,
        );
        held.push(payout.id);
        failures.add(
          STATUS_READ_HELD,
          new Error("A payout's gateway id is unknown to the gateway; held"),
          { payoutId: payout.id, providerPayoutId, detail: read.detail },
          { level: "error" },
        );
        // Marked once, so an operator can list it and settle it through the door.
        await parkConsultantPayoutForOperator(
          payout.id,
          "UNKNOWN_GATEWAY_ID",
          `RazorpayX does not know ${providerPayoutId}: ${read.detail}`,
        );
        return;
      }
      if (!read || read.kind === "HOLD") {
        console.log(`   The status read proved nothing - skipping`);
        errors.push(
          read?.why === "UNKNOWN_STATUS"
            ? `Payout ${payout.id}: Unknown gateway status ${read.detail}`
            : `Payout ${payout.id}: Could not query gateway status${read ? ` (${read.detail})` : ""}`,
        );
        return;
      }

      // The webhook engine records the money for every transition and is idempotent against a live webhook.
      const mappedStatus = CONSULTANT_STATUS_FOR_READ[read.kind];
      console.log(`   Gateway status: ${read.gatewayStatus}`);
      if (mappedStatus !== payout.status) {
        const gatewayFailure =
          read.kind === "FAILED" || read.kind === "REVERSED"
            ? read.gatewayFailure
            : undefined;
        noteUnknownFailureCode(failures, payout.id, gatewayFailure);
        await handlePayoutWebhook(
          payout.provider,
          providerPayoutId,
          mappedStatus,
          read.kind === "FAILED" || read.kind === "REVERSED"
            ? read.gatewayReason
            : undefined,
          read.kind === "COMPLETED" ? read.utr : undefined,
          undefined,
          gatewayFailure,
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

  const org = orgWentFirst ?? (await orgRail(secondRail));
  reconciledCount += org.reconciled;
  retriedCount += org.retried;
  skippedCount += org.skipped;
  held.push(...org.held);
  parked.push(...org.parked);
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
  console.log(`   Parked for an operator: ${parked.length}`);

  failures.flush();

  return {
    success: errors.length === 0,
    totalProcessed,
    reconciledCount,
    retriedCount,
    failedCount,
    skippedCount,
    held,
    parked,
    errors,
    timestamp: new Date().toISOString(),
    checkpoint,
    notice:
      earlierDaySends.count > 0
        ? `${earlierDaySends.count} payout(s) admitted on an earlier day were sent today: ${formatNotificationMoney(earlierDaySends.totalPaise, SETTLEMENT_CURRENCY)}`
        : null,
  };
}

interface StuckOrgPayoutsRun {
  processed: number;
  reconciled: number;
  retried: number;
  skipped: number;
  held: string[];
  parked: string[];
  errors: string[];
}

/**
 * The same rules for OrganizationPayout: a row with no gateway id is looked up
 * by reference id, and only a confirmed "gateway has none" retries it in place
 * through the send gate, or parks it for a person. This job never fails one.
 */
async function handleStuckOrgPayouts(
  stuckThreshold: Date,
  razorpayConfigured: boolean,
  limit: number,
  pastDeadline: RunDeadline,
  runEndsAt: number,
  failures: RunFailureReporter,
  signal: AbortSignal,
): Promise<StuckOrgPayoutsRun> {
  const run: StuckOrgPayoutsRun = {
    processed: 0,
    reconciled: 0,
    retried: 0,
    skipped: 0,
    held: [],
    parked: [],
    errors: [],
  };
  const stuck = await prisma.organizationPayout.findMany({
    where: stuckPayoutWhere(stuckThreshold),
    select: {
      id: true,
      gatewayPayoutId: true,
      retryCount: true,
      debitAccountHash: true,
    },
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
        await reconcileStuckOrgPayout(payout, run, runEndsAt, failures, signal);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        run.errors.push(`OrgPayout ${payout.id}: ${message}`);
      }
    },
  );
  return run;
}

async function reconcileStuckOrgPayout(
  payout: {
    id: string;
    gatewayPayoutId: string | null;
    retryCount: number;
    debitAccountHash: string | null;
  },
  run: StuckOrgPayoutsRun,
  runEndsAt: number,
  failures: RunFailureReporter,
  signal: AbortSignal,
): Promise<void> {
  const parkOnOtherAccount = async (other: OtherDebitAccount) => {
    const out = await parkOrgPayoutForOperator(
      payout.id,
      other.cause,
      other.detail,
    );
    if (out === "moved") run.skipped++;
    else run.parked.push(payout.id);
  };
  let gatewayPayoutId = payout.gatewayPayoutId;
  if (!gatewayPayoutId) {
    const ref = await findRazorpayPayoutByReference(payout);
    // Whatever the lookup answered, the run that took the lease over decides this row.
    if (signal.aborted) {
      run.skipped++;
      return;
    }
    if (ref.kind === "other_debit_account") return parkOnOtherAccount(ref);
    if (ref.kind === "gateway_error" || ref.kind === "ambiguous") {
      run.errors.push(
        `OrgPayout ${payout.id}: reference lookup ${ref.kind} (${ref.detail})`,
      );
      return;
    }
    if (ref.kind === "none") {
      // The same retry in place, ceiling and key window as the consultant rail.
      const retry = await retryStagedOrgPayout(payout.id, {
        deadlineAt: runEndsAt,
        signal,
      });
      const outcome = noteRetry(retry, payout, failures);
      if (outcome === "retried") run.retried++;
      else if (outcome === "parked") run.parked.push(payout.id);
      else run.skipped++;
      return;
    }
    await prisma.organizationPayout.updateMany({
      where: { id: payout.id, gatewayPayoutId: null },
      data: { gatewayPayoutId: ref.providerPayoutId },
    });
    gatewayPayoutId = ref.providerPayoutId;
  }

  const lookup = await getRazorpayPayoutStatus(gatewayPayoutId, payout);
  if (lookup.kind === "other_debit_account") return parkOnOtherAccount(lookup);
  await recordStatusRead({ rail: "org", id: payout.id }, lookup, (err) =>
    failures.add(
      "payout.gateway-status-unrecorded",
      err,
      { payoutId: payout.id },
      {
        level: "warning",
      },
    ),
  );
  const read = classifyPayoutStatusRead(lookup);
  if (read.kind === "HOLD" && read.why === "UNKNOWN_ID") {
    run.held.push(payout.id);
    failures.add(
      STATUS_READ_HELD,
      new Error("A payout's gateway id is unknown to the gateway; held"),
      { payoutId: payout.id, gatewayPayoutId, detail: read.detail },
      { level: "error" },
    );
    // Marked once, so an operator can list it and settle it through the door.
    await parkOrgPayoutForOperator(
      payout.id,
      "UNKNOWN_GATEWAY_ID",
      `RazorpayX does not know ${gatewayPayoutId}: ${read.detail}`,
    );
    return;
  }
  if (read.kind === "HOLD") {
    run.errors.push(
      read.why === "UNKNOWN_STATUS"
        ? `OrgPayout ${payout.id}: Unknown gateway status ${read.detail}`
        : `OrgPayout ${payout.id}: Could not query gateway status (${read.detail})`,
    );
    return;
  }
  const moved = await applyOrgGatewayStatus(payout.id, read);
  if (moved) run.reconciled++;
}
