import prisma from "@/lib/prisma";
import { startDeadline, untilAborted } from "@/lib/cron/run-deadline";
import { withCronLock } from "@/lib/cron/with-cron-lock";
import { ENABLE_LIVE_PAYOUTS } from "@/lib/feature-flags";
import {
  APPROVED_PAYOUT_WHERE,
  createPayoutBatchSlice,
  mintTransientRetries,
  processApprovedPayouts,
  REQUEST_PAYOUT_RUN_BOUNDS,
} from "./payout-service";
import {
  createOrgPayoutBatches,
  pendingOrgPayoutWhere,
  processPendingOrgPayouts,
  type OrgBatchResult,
} from "./org-payout-service";
import { readPayoutControls } from "./payout-controls";

export interface CreatePayoutBatchesRun {
  success: boolean;
  batchId: string;
  consultantPayoutsMinted: number;
  org: OrgBatchResult;
  failed: number;
  remaining: number;
  /** Why the run minted less than it could: the stop switch, or the cap per payout leaving earnings for later. */
  notice: string | null;
}

/**
 * The scheduled consultant and org batch, `limit` units per rail. The org
 * period ends at `windowStart` so every slice of one window reuses the same
 * idempotency key; a manual run without it ends the period now. Both rails
 * stop starting payees at one deadline counted from `startedAt`, and report
 * the payees they did not reach as `remaining`.
 */
export async function runCreatePayoutBatches(opts: {
  limit: number;
  windowStart?: Date;
  createdBy?: string;
  startedAt?: number;
}): Promise<CreatePayoutBatchesRun> {
  return withCronLock(
    "create-payout-batch",
    { failMode: "closed" },
    async ({ signal }) => {
      const pastDeadline = untilAborted(startDeadline(opts.startedAt), signal);
      const consultant = await createPayoutBatchSlice({
        limit: opts.limit,
        windowStart: opts.windowStart,
        createdBy: opts.createdBy,
        pastDeadline,
      });
      const org = await createOrgPayoutBatches({
        periodEnd: opts.windowStart ?? new Date(),
        limit: opts.limit,
        createdBy: opts.createdBy,
        pastDeadline,
      });
      const notices = [
        consultant.stopped || org.stopped
          ? "payouts are stopped; the batch minted nothing more"
          : null,
        consultant.capSplits.payouts > 0
          ? `the cap per payout left ${consultant.capSplits.leftPaise} paise of ${consultant.capSplits.payouts} expert(s) for a later payout`
          : null,
      ].filter((n): n is string => n !== null);
      return {
        success: true,
        batchId: consultant.batchId,
        consultantPayoutsMinted: consultant.minted,
        org,
        failed: consultant.failed + org.failed,
        remaining: consultant.remaining + org.remaining,
        notice: notices.length > 0 ? notices.join("; ") : null,
      };
    },
  );
}

/**
 * The service returns [] when ENABLE_LIVE_PAYOUTS is off (the freeze parks
 * APPROVED rows by design), when the Redis lock is held, and when the balance
 * preflight holds the slice; only the freeze is not a fault.
 */
export function classifyEmptyRun(input: {
  waiting: number;
  /** APPROVED organisation payouts the stop switch holds; counted only while it is on. */
  orgWaiting: number;
  livePayoutsEnabled: boolean;
  payoutsStopped: boolean;
}):
  | { kind: "ok" }
  | { kind: "parked"; notice: string }
  | { kind: "failed"; error: string } {
  if (input.waiting === 0 && input.orgWaiting === 0) return { kind: "ok" };
  if (!input.livePayoutsEnabled) {
    return {
      kind: "parked",
      notice: `live payouts disabled (ENABLE_LIVE_PAYOUTS); ${input.waiting + input.orgWaiting} APPROVED payout(s) parked by design`,
    };
  }
  if (input.payoutsStopped) {
    return {
      kind: "parked",
      notice: `payouts stopped by an administrator; ${input.waiting + input.orgWaiting} APPROVED payout(s) wait (${input.waiting} expert, ${input.orgWaiting} organisation)`,
    };
  }
  if (input.waiting === 0) return { kind: "ok" };
  return {
    kind: "failed",
    error: `${input.waiting} APPROVED payouts waiting; processing lock held or RazorpayX balance short`,
  };
}

export interface ProcessPayoutsRun {
  success: boolean;
  processed: number;
  succeeded: number;
  failed: number;
  orgAdvanced: number;
  orgErrors: number;
  /** Successor payouts minted this run for transient failures whose retry was due. */
  retriesMinted: number;
  /** Due retries whose transaction failed; each rolled back alone and the run went on. */
  retryFailures: number;
  notice: string | null;
  errors: string[];
}

/**
 * The scheduled disbursement run, consultant then org, `limit` units per rail. Transient failures whose
 * retry is due get their successor first, which joins this run's approved queue in its order and gates.
 * `success` is false only when APPROVED rows wait behind a held lock or a balance hold;
 * row failures are counted in `failed` and `orgErrors`.
 */
export async function runProcessPayouts(opts: {
  limit: number;
  triggeredByUserId?: string;
}): Promise<ProcessPayoutsRun> {
  return withCronLock(
    "process-payouts",
    { failMode: "closed" },
    async ({ signal }) => {
      const payoutsStopped = (await readPayoutControls(prisma)).payoutsStopped;
      const retries = await mintTransientRetries({
        limit: opts.limit,
        signal,
      });
      const results = await processApprovedPayouts({
        ...REQUEST_PAYOUT_RUN_BOUNDS,
        limit: opts.limit,
        triggeredByUserId: opts.triggeredByUserId,
        signal,
      });
      // A row claimed by a concurrent run belongs to that run.
      const counted = results.filter((r) => !r.skipped);
      const succeeded = counted.filter((r) => r.success).length;
      const errors = counted
        .filter((r) => !r.success && r.error)
        .map((r) => `Payout ${r.payoutId}: ${r.error}`);

      const org = await processPendingOrgPayouts({
        limit: opts.limit,
        triggeredByUserId: opts.triggeredByUserId,
        signal,
      });
      errors.push(...org.errors);

      let notice: string | null = null;
      let lockFault = false;
      if (results.length === 0) {
        // A stop that committed after the first read empties the run too: read it again before calling the run a fault.
        const stoppedNow =
          payoutsStopped ||
          retries.stopped ||
          (await readPayoutControls(prisma)).payoutsStopped;
        const verdict = classifyEmptyRun({
          waiting: await prisma.expertPayout.count({
            where: APPROVED_PAYOUT_WHERE,
          }),
          orgWaiting: stoppedNow
            ? await prisma.organizationPayout.count({
                where: pendingOrgPayoutWhere(),
              })
            : 0,
          livePayoutsEnabled: ENABLE_LIVE_PAYOUTS,
          payoutsStopped: stoppedNow,
        });
        if (verdict.kind === "parked") notice = verdict.notice;
        if (verdict.kind === "failed") {
          lockFault = true;
          errors.push(verdict.error);
        }
      }
      const capWaits = results.flatMap((r) => (r.capWait ? [r.capWait] : []));
      if (capWaits.length > 0) {
        const caps = [...new Set(capWaits.flatMap((w) => w.caps))];
        const totalPaise = capWaits.reduce((s, w) => s + w.amountPaise, 0);
        notice = `${capWaits.length} approved payout(s) totalling ${totalPaise} paise wait for ${caps.join(" and ")}`;
      }

      return {
        success: !lockFault,
        processed: counted.length,
        succeeded,
        failed: counted.length - succeeded,
        orgAdvanced: org.advanced,
        orgErrors: org.errors.length,
        retriesMinted: retries.minted,
        retryFailures: retries.failed,
        notice,
        errors,
      };
    },
  );
}
