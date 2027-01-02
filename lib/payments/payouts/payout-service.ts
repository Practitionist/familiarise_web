/**
 * Payout Service
 * Provider-agnostic expert payout orchestration with admin approval workflow.
 */

import { casMiss } from "@/lib/cron/run-counters";
import * as Sentry from "@sentry/nextjs";
import {
  reportSentryError,
  reportSentryMessage,
} from "@/lib/observability/report";
import {
  recordSystemEvent,
  recordSystemEventSafe,
} from "@/lib/enterprise/system-events";
import prisma, { type PrismaLike, type Tx } from "@/lib/prisma";
import {
  PayoutStatus,
  PayoutMethod,
  PayoutAccountType,
  PaymentGateway,
  EarningStatus,
  Prisma,
  type PayoutHoldGate,
} from "@prisma/client";
import { isUniqueViolation } from "@/lib/db/pg-errors";
import { isUniqueViolationOn } from "@/lib/db/unique-violation";
import {
  isTransientTransactionAbort,
  withSerializableRetry,
} from "@/lib/db/serializable-retry";
import { Refusal } from "@/lib/errors/refusal";
import {
  MAX_PAYOUT_ATTEMPTS,
  PAYOUT_CONSTANTS,
  PAYOUTS_PAUSED_MESSAGE,
  TRANSIENT_RETRY_DELAYS_MS,
} from "./constants";
import {
  payoutAccountChangedAt,
  payoutAccountHold,
  payoutEligibilityReason,
  type DefaultAccountState,
  type PayoutEligibilityReason,
} from "./payout-requirements";
import {
  dailyCapsCrossed,
  plannedDailyCapWaits,
  markExpertSendStarting,
  PayoutCreationStoppedError,
  PayoutExpertPausedError,
  readPayoutControls,
  databaseNow,
  lastBrakeCheck,
  lockExpertRowForShare,
  lockPaymentsForMint,
  readPayoutControlsForMint,
  SEND_START_REASONS,
  SendRefusedBeforeRequest,
  sendStartOrConflict,
  type SendStartRefusal,
  type DailyPayoutCap,
  type PayoutControls,
} from "./payout-controls";
import {
  earningsWithinPayoutCap,
  payoutHoldGates,
  readCompletedPayoutFacts,
} from "./payout-risk-gates";
import { isUnimplementedGateway } from "@/lib/payments/constants";
import {
  debitAccountFingerprint,
  getRazorpayPayoutsService,
  isRazorpayPayoutsConfigured,
} from "./razorpay-payouts";
import { returnPayoutFee } from "@/lib/payments/ledger/payout-fee";
import { postLedgerTxn } from "@/lib/payments/ledger/post";
import {
  clawbackRecoveredPaise,
  outstandingClawbackPaise,
  recoverClawbackOnPayout,
  recoverablePaise,
  releaseClawbackRecovery,
  releaseClawbackRecoveryAbove,
  retakeClawbackRecovery,
  voidClawbacksRaisedOnPayout,
} from "./clawback-recovery";
import { postExpertPayoutClawback } from "@/lib/payments/operations/reversal-engine";
import { randomUUID } from "crypto";
import {
  acquireLock,
  releaseLock,
  isMockRedis,
  checkRedisHealth,
} from "@/lib/redis";
import {
  CronLockHeldError,
  CronLockUnavailableError,
} from "@/lib/cron/with-cron-lock";
import {
  createRunFailureReporter,
  type RunFailureReporter,
} from "@/lib/observability/run-failures";
import type { RunDeadline } from "@/lib/cron/run-deadline";
import { assertPayoutBalance } from "./balance-preflight";
import { ENABLE_LIVE_PAYOUTS } from "@/lib/feature-flags";
import { resolveEffectiveTdsRate } from "@/lib/compliance/tds";
import {
  expertPanOnFile,
  earningsGrossPaise,
  mostOwnTdsPaise,
  planExpertPayoutTds,
  type ExpertTdsInput,
  type ExpertTdsPlan,
} from "./expert-tds";
import {
  getCurrentFYCumulativePayments,
  getIndianFinancialYear,
  recordTDSDeduction,
  recordTdsReversal,
} from "@/lib/payments/tax/tds-service";
import { notifyPayoutFailed, notifyPayoutProcessed } from "@/lib/novu/service";
import { attemptTrigger, type StagedTrigger } from "@/lib/novu/outbox";
import { EMAIL_BUDGET_MS } from "@/lib/email/config";
import {
  MONEY_EMAIL_TYPES,
  stagePayoutStatusEmail,
} from "@/lib/email/senders/money";
import {
  attemptStaged as attemptStagedEmails,
  type StagedRecipientEmail,
} from "@/lib/email/send-to-recipients";
import { getAppUrl } from "@/lib/url";
import {
  PAYOUT_ACCOUNT_PAUSED_NOTICE,
  withSubmittedFlag,
} from "@/lib/dashboard/earnings-state";
import { goHref } from "@/lib/dashboard/go";
import { formatNotificationMoney } from "@/lib/novu/humanize";
import { sumPaise } from "@/lib/payments/utils/money";
import { NOTHING_WITHHELD } from "./cancel-open-payouts";
import { moneyHeldPayouts, type MoneyHold } from "./held-payouts";
import { awaitsPersonsAnswer, lockEarningsForSend } from "./person-answer-gate";
import { bearKeptPayAgain } from "./kept-pay";
import { followConfirmedPayout } from "@/lib/payments/operations/corrected-fault";
import { returnExpertShares } from "./returned-earnings";
import {
  buildPayoutCompletionPostings,
  buildPayoutReversalPostings,
  classifyGatewaySubmissionError,
  decidePayoutSend,
  DISPUTE_GATED_PAYMENT_WHERE,
  MEMBER_OVERAGE_GATED_PAYMENT_WHERE,
  REFUND_GATED_PAYMENT_WHERE,
  resolveCompletionTdsWindow,
  resolvePayoutMsmeDeadline,
  assertGatewayPayoutIsOurs,
  debitAccountDoubt,
  GatewayPayoutAlreadyBoundError,
  lockMemberOveragesForSend,
  NOT_PARKED,
  ParkedPayoutGatewayCheckError,
  parkedPayoutReason,
  payoutsDeductedWithin,
  PayoutNotParkedError,
  stagedRetryParkCause,
  type ParkedPayoutResolution,
  type PayoutDestinationCheck,
  type PayoutParkCause,
  type PayoutSendChecks,
  type StagedPayoutRetry,
} from "./shared-lifecycle";
import {
  assertNoGatewayPayoutUnderReference,
  assertPayoutReadable,
  findRazorpayPayoutByReference,
  readGatewayPayoutFacts,
} from "./payout-gateway-lookup";
import { NO_MONEY_OWED_PAYMENT } from "@/scripts/earnings/release-earnings";
import {
  goLiveProblem,
  payablePaymentWhere,
  practicePaymentWhere,
} from "@/lib/payments/go-live";
import { recordGatewayPayoutStatus } from "./gateway-payout-status";
import { isId } from "@/schemas/common/id";
import { SETTLEMENT_CURRENCY } from "@/lib/payments/settlement-currency";
import {
  classifyPayoutFailure,
  LOCAL_FAILURE,
  type ClassifiedFailure,
  type GatewayFailure,
} from "./payout-failure-class";
import {
  failedForPracticeMoney,
  goesToCurrentAccount,
  PRACTICE_PAYOUT_WORDS,
  payoutFailureFirstSentence,
  payoutFailureMessage,
  payoutReturnedFirstSentence,
  wentToEarlierAccount,
  type PayoutFailureNoticeKind,
} from "@/lib/dashboard/payout-failure-words";
import { lockExpertPayoutDefault } from "./payout-account-change";
import { validationFields } from "./payout-account-name-check";

/** Earnings a batch may claim: READY, unbatched, nothing owed back on the payment, and no practice money. */
const batchableEarnings = () =>
  ({
    status: EarningStatus.READY,
    payoutId: null,
    payment: { ...NO_MONEY_OWED_PAYMENT, AND: [payablePaymentWhere()] },
  }) satisfies Prisma.ExpertEarningsWhereInput;

export interface PayoutSummary {
  id: string;
  expertProfileId: string;
  expertName: string;
  expertEmail: string | null;
  amountPaise: number;
  currency: string;
  status: PayoutStatus;
  method: PayoutMethod;
  provider: PaymentGateway;
  earningsCount: number;
  createdAt: Date;
}

export interface PayoutResult {
  payoutId: string;
  success: boolean;
  providerPayoutId?: string;
  error?: string;
  /** True when another run's CAS claim won this payout (APPROVED → PROCESSING matched 0 rows). */
  skipped?: boolean;
  /** The daily caps this payout waits for; it stays APPROVED until a later IST day or a bypass. */
  capWait?: { caps: DailyPayoutCap[]; amountPaise: number };
}

export interface BatchResult {
  batchId: string;
  total: number;
  successful: number;
  failed: number;
  results: PayoutResult[];
}

export interface ExpertPayoutEligibility {
  expertProfileId: string;
  isEligible: boolean;
  readyAmount: number;
  minimumAmount: number;
  /** A VERIFIED default account; an unverified one still reads false. */
  hasPayoutAccount: boolean;
  defaultAccountId?: string;
  provider?: PaymentGateway;
  /** The first failing gate in batch order; null when eligible. */
  reason: PayoutEligibilityReason | null;
}

export async function getPendingPayouts(): Promise<PayoutSummary[]> {
  // join-loading: allow whole-row money read, deferred to an explicit-select rewrite
  const payouts = await prisma.expertPayout.findMany({
    where: { status: PayoutStatus.PENDING },
    include: {
      expertProfile: {
        include: {
          user: { select: { name: true, email: true } },
        },
      },
      earnings: true,
    },
    orderBy: { createdAt: "desc" },
  });

  return payouts.map((p) => ({
    id: p.id,
    expertProfileId: p.expertProfileId,
    expertName: p.expertProfile.user.name || "Unknown",
    expertEmail: p.expertProfile.user.email,
    amountPaise: p.amountPaise,
    currency: SETTLEMENT_CURRENCY,
    status: p.status,
    method: p.method,
    provider: p.provider,
    earningsCount: p.earnings.length,
    createdAt: p.createdAt,
  }));
}

export async function checkPayoutEligibility(
  expertProfileId: string,
): Promise<ExpertPayoutEligibility> {
  const readyEarningsAgg = await prisma.expertEarnings.aggregate({
    where: { expertProfileId, ...batchableEarnings() },
    _sum: { expertSharePaise: true, refundedSharePaise: true },
  });

  const readyAmount =
    sumPaise(readyEarningsAgg._sum.expertSharePaise) -
    sumPaise(readyEarningsAgg._sum.refundedSharePaise);

  const defaultAccount = await prisma.payoutAccount.findFirst({
    where: { expertProfileId, isDefault: true },
    select: {
      id: true,
      provider: true,
      isVerified: true,
      nameCheck: true,
      payoutsAllowedFromAt: true,
      payoutsFrozenAt: true,
    },
  });
  const taxInfo = await prisma.expertTaxInfo.findUnique({
    where: { expertProfileId },
    select: { isIndianResident: true },
  });
  const verifiedAccount = defaultAccount?.isVerified ? defaultAccount : null;

  const reason = payoutEligibilityReason({
    livePayoutsEnabled: ENABLE_LIVE_PAYOUTS,
    isIndianResident: taxInfo?.isIndianResident ?? true,
    defaultAccount,
    readyAmount,
    minimumAmount: PAYOUT_CONSTANTS.MINIMUM_PAYOUT_AMOUNT,
  });

  return {
    expertProfileId,
    isEligible: reason === null,
    readyAmount,
    minimumAmount: PAYOUT_CONSTANTS.MINIMUM_PAYOUT_AMOUNT,
    hasPayoutAccount: !!verifiedAccount,
    defaultAccountId: verifiedAccount?.id,
    provider: verifiedAccount?.provider,
    reason,
  };
}

const PAYOUT_BATCH_LOCK_KEY = "lock:payout_batch_creation";
const PAYOUT_BATCH_LOCK_TTL = 15 * 60_000;

interface PayoutBatchRun {
  batchId: string;
  minted: number;
  /** Experts whose mint threw; the rest of the batch still ran. */
  failed: number;
}

/** An administrator's batch; refused while the stop switch is on. */
export async function createPayoutBatch(
  expertProfileIds?: string[],
  opts?: { createdBy?: string },
): Promise<PayoutBatchRun> {
  const { batchId, minted, failed, stopped } = await runPayoutBatch(
    expertProfileIds,
    opts ?? {},
  );
  if (stopped && minted === 0) throw new PayoutCreationStoppedError();
  return { batchId, minted, failed };
}

export interface PayoutBatchSlice extends PayoutBatchRun {
  remaining: number;
  /** The stop switch was on, so the slice minted nothing more once it read it. */
  stopped: boolean;
  /** Payouts the cap per payout split, and the money their experts' remaining earnings keep for a later payout. */
  capSplits: { payouts: number; leftPaise: number };
}

/**
 * One bounded slice of the scheduled batch: mints at most `limit` payouts and
 * skips experts already given a batch payout since `windowStart`, so every
 * slice of one window batches each expert at most once.
 */
export async function createPayoutBatchSlice(opts: {
  limit: number;
  windowStart?: Date;
  createdBy?: string;
  /** True once the run must stop starting experts; the rest are reported as `remaining`. */
  pastDeadline?: RunDeadline;
}): Promise<PayoutBatchSlice> {
  return runPayoutBatch(undefined, opts);
}

/** The longest a payout entry point waits on the Redis health ping. */
const REDIS_HEALTH_TIMEOUT_MS = 1_500;

/** True only when Redis answers its ping in time: a ping that stalls is a Redis that is down, and the caller fails closed. */
async function redisAnswersInTime(): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      checkRedisHealth(),
      new Promise<boolean>((resolve) => {
        timer = setTimeout(() => resolve(false), REDIS_HEALTH_TIMEOUT_MS);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function runPayoutBatch(
  expertProfileIds: string[] | undefined,
  opts: {
    createdBy?: string;
    limit?: number;
    windowStart?: Date;
    pastDeadline?: RunDeadline;
  },
): Promise<PayoutBatchSlice> {
  // Fail closed when Redis is mocked or unreachable so concurrent callers cannot double-batch.
  if (isMockRedis()) {
    throw new CronLockUnavailableError("create-payout-batch");
  }
  if (!(await redisAnswersInTime())) {
    throw new CronLockUnavailableError("create-payout-batch");
  }

  const lockToken = await acquireLock(
    PAYOUT_BATCH_LOCK_KEY,
    PAYOUT_BATCH_LOCK_TTL,
  );
  if (!lockToken) {
    throw new CronLockHeldError("create-payout-batch");
  }

  try {
    // Random v4, not newId(): the batch label keeps 8 random hex digits, and a v7 starts with the clock.
    const batchId = `batch_${Date.now()}_${randomUUID().slice(0, 8)}`;
    const capSplits = { payouts: 0, leftPaise: 0 };
    if ((await readPayoutControls(prisma)).payoutsStopped) {
      console.warn(`[Payouts] Payouts are stopped; ${batchId} mints nothing`);
      return {
        batchId,
        minted: 0,
        failed: 0,
        remaining: 0,
        stopped: true,
        capSplits,
      };
    }

    // A paused expert is left out, so they never spend the slice budget.
    const eligibleExperts = await prisma.expertEarnings.groupBy({
      by: ["expertProfileId"],
      where: {
        ...batchableEarnings(),
        ...(expertProfileIds?.length
          ? { expertProfileId: { in: expertProfileIds } }
          : {}),
        expertProfile: {
          payoutsPausedAt: null,
          ...(opts.windowStart
            ? {
                payouts: {
                  none: {
                    isInstant: false,
                    // A retry of a failed payout is not this window's batch payout.
                    retryOfPayoutId: null,
                    createdAt: { gte: opts.windowStart },
                  },
                },
              }
            : {}),
        },
      },
      orderBy: { expertProfileId: "asc" },
      _sum: { expertSharePaise: true },
      having: {
        expertSharePaise: {
          _sum: { gte: PAYOUT_CONSTANTS.MINIMUM_PAYOUT_AMOUNT },
        },
      },
    });

    // Only a minted payout spends the slice budget; a skipped expert is a cheap read.
    let minted = 0;
    let visited = 0;
    let stopped = false;
    const failures: Array<{ expertProfileId: string; error: string }> = [];
    for (const { expertProfileId } of eligibleExperts) {
      if (opts.limit !== undefined && minted >= opts.limit) break;
      // A skipped expert costs a read too, so the run's time bounds the loop as well as the mint count.
      if (opts.pastDeadline?.()) break;
      visited += 1;
      try {
        const payout = await mintExpertPayout({
          expertProfileId,
          batchId,
          idempotencyKey: `payout_${expertProfileId}_${batchId}`,
          createdBy: opts.createdBy ?? "SYSTEM_CRON",
        });
        if (payout) minted += 1;
        if (payout && payout.leftPaise > 0) {
          capSplits.payouts += 1;
          capSplits.leftPaise += payout.leftPaise;
        }
      } catch (error) {
        // A stop that lands mid-run ends it; a pause that lands mid-run skips that expert.
        if (error instanceof PayoutCreationStoppedError) {
          stopped = true;
          break;
        }
        if (error instanceof PayoutExpertPausedError) continue;
        const message = error instanceof Error ? error.message : String(error);
        console.error(
          `[Payouts] Mint failed for expert ${expertProfileId} in ${batchId}: ${message}`,
        );
        failures.push({
          expertProfileId,
          error: message.slice(0, 300),
        });
      }
    }

    if (failures.length > 0) {
      reportSentryMessage("payout-batch-mint-failures", {
        subsystem: "payments",
        level: "error",
        extra: { batchId, failed: failures.length, failures },
      });
    }
    if (capSplits.payouts > 0) {
      reportSentryMessage("payout-batch-cap-split", {
        subsystem: "payments",
        level: "warning",
        extra: { batchId, ...capSplits },
      });
    }

    return {
      batchId,
      minted,
      failed: failures.length,
      remaining: eligibleExperts.length - visited,
      stopped,
      capSplits,
    };
  } finally {
    await releaseLock(PAYOUT_BATCH_LOCK_KEY, lockToken);
  }
}

interface ExpertPayoutDraft {
  expertProfileId: string;
  batchId: string;
  idempotencyKey: string;
  isInstant?: boolean;
  createdBy?: string;
}

/**
 * Atomically sums an expert's READY earnings, creates the payout row, and
 * claims the earnings READY → BATCHED inside a single transaction.
 */
function resolvePayoutMethodFromAccountType(
  accountType: PayoutAccountType,
): PayoutMethod {
  switch (accountType) {
    case PayoutAccountType.BANK_ACCOUNT:
      return PayoutMethod.BANK_TRANSFER;
    case PayoutAccountType.UPI:
      return PayoutMethod.UPI;
    case PayoutAccountType.STRIPE_CONNECT:
      return PayoutMethod.STRIPE_TRANSFER;
    default: {
      const unhandled: never = accountType;
      throw new Error(`Unhandled payout account type: ${String(unhandled)}`);
    }
  }
}

function resolveMintedPayoutCreator(
  draft: ExpertPayoutDraft,
  msmeUserId: string | null | undefined,
): string {
  if (draft.createdBy) {
    return draft.createdBy;
  }
  if (draft.isInstant) {
    return msmeUserId ?? "EXPERT_SELF";
  }
  return "SYSTEM_CRON";
}

/** The earnings a payout takes now, oldest first up to the cap per payout; null below the smallest payout. The mint and the preview both read it. */
async function payoutEarningsSelection(
  db: PrismaLike,
  expertProfileId: string,
  perPayoutCapPaise: number | null,
): Promise<{
  chosen: Array<{ id: string; paymentId: string; netPaise: number }>;
  amountPaise: number;
  overPayoutCap: boolean;
  /** READY earnings the cap per payout leaves for a later payout. */
  leftPaise: number;
} | null> {
  const readyEarnings = await db.expertEarnings.findMany({
    where: { expertProfileId, ...batchableEarnings() },
    select: {
      id: true,
      paymentId: true,
      expertSharePaise: true,
      refundedSharePaise: true,
    },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
  });
  const earnings = readyEarnings.map((e) => ({
    id: e.id,
    paymentId: e.paymentId,
    netPaise: Math.max(e.expertSharePaise - e.refundedSharePaise, 0),
  }));
  const picked = earningsWithinPayoutCap(earnings, perPayoutCapPaise);
  if (picked.amountPaise < PAYOUT_CONSTANTS.MINIMUM_PAYOUT_AMOUNT) return null;
  const readyPaise = earnings.reduce((sum, e) => sum + e.netPaise, 0);
  return { ...picked, leftPaise: readyPaise - picked.amountPaise };
}

/**
 * What this week's batch takes, by the mint's own selection, when the cap per payout leaves part of the
 * available balance for later payouts; null when it takes all of it, nothing, or one earning over the cap.
 */
export async function nextBatchTakesPaise(
  expertProfileId: string,
  perPayoutCapPaise: number | null,
  readyPaise: number,
): Promise<number | null> {
  // At or under the cap the batch takes everything, so nothing is read.
  if (perPayoutCapPaise === null || readyPaise <= perPayoutCapPaise) {
    return null;
  }
  const picked = await payoutEarningsSelection(
    prisma,
    expertProfileId,
    perPayoutCapPaise,
  );
  if (!picked || picked.overPayoutCap || picked.leftPaise === 0) return null;
  return picked.amountPaise;
}

/** The risk gates that hold a payout of these earnings minted now; empty when it is approved without a person. */
async function expertPayoutHoldGates(
  db: PrismaLike,
  input: {
    expertProfileId: string;
    picked: { amountPaise: number; overPayoutCap: boolean };
    controls: PayoutControls;
    account: Parameters<typeof payoutAccountChangedAt>[0];
    mintedAt: Date;
  },
): Promise<PayoutHoldGate[]> {
  return payoutHoldGates({
    amountPaise: input.picked.amountPaise,
    autoApproveLimitPaise: input.controls.autoApproveLimitPaise,
    ...(await readCompletedPayoutFacts(db, input.expertProfileId)),
    accountChangedAtMs: payoutAccountChangedAt(input.account),
    mintedAt: input.mintedAt,
    overPayoutCap: input.picked.overPayoutCap,
  });
}

/**
 * Mints one payout from the expert's oldest READY earnings up to the cap per payout, approved without a
 * person only when no risk gate holds it; throws while payouts are stopped or the expert is paused.
 */
async function mintExpertPayout(draft: ExpertPayoutDraft): Promise<{
  id: string;
  amount: number;
  status: PayoutStatus;
  /** READY earnings the cap per payout left for a later payout. */
  leftPaise: number;
} | null> {
  const { expertProfileId, batchId } = draft;

  // Serializable: a clawback or a bank change committing after these reads conflicts and retries.
  return withSerializableRetry(() =>
    prisma.$transaction(
      async (tx) => {
        // Ordered against Stop: once a stop returns, no mint that has not committed can create a payout.
        const controls = await readPayoutControlsForMint(tx);
        if (controls.payoutsStopped) throw new PayoutCreationStoppedError();
        // The pause is read under the expert row's share lock, which a pause's write also needs: a pause in
        // progress waits for this mint, and one committed after this snapshot aborts it for a retry that sees it.
        await lockExpertRowForShare(tx, expertProfileId);
        const msmeProfile = await tx.expertProfile.findUnique({
          where: { id: expertProfileId },
          select: {
            userId: true,
            msmeStatus: true,
            writtenAgreementWithFamiliarise: true,
            payoutsPausedAt: true,
          },
        });
        if (msmeProfile?.payoutsPausedAt) {
          throw new PayoutExpertPausedError(expertProfileId);
        }
        // The account and its change time are read with the other gates, so a change committed first is seen.
        const account = await tx.payoutAccount.findFirst({
          where: {
            expertProfileId,
            isDefault: true,
            isVerified: true,
          },
        });
        if (!account) {
          console.warn(
            `No verified payout account for expert ${expertProfileId}`,
          );
          return null;
        }
        const hold = payoutAccountHold(account);
        if (hold) {
          console.warn(`Skipping expert ${expertProfileId}: ${hold}`);
          return null;
        }
        // Skip unimplemented gateways before claiming earnings into BATCHED.
        if (isUnimplementedGateway(account.provider)) {
          console.warn(
            `Skipping expert ${expertProfileId}: payout account is on ` +
              `"${account.provider}", which has no implementation.`,
          );
          return null;
        }
        const method = resolvePayoutMethodFromAccountType(account.accountType);
        const resolvedCreatedBy = resolveMintedPayoutCreator(
          draft,
          msmeProfile?.userId,
        );
        const picked = await payoutEarningsSelection(
          tx,
          expertProfileId,
          controls.perPayoutCapPaise,
        );
        if (!picked) return null;
        await lockPaymentsForMint(
          tx,
          picked.chosen.map((e) => e.paymentId),
        );
        const amount = picked.amountPaise;

        const mintedAt = new Date();
        const holdGates = await expertPayoutHoldGates(tx, {
          expertProfileId,
          picked,
          controls,
          account,
          mintedAt,
        });
        const shouldAutoApprove = holdGates.length === 0;

        const payout = await tx.expertPayout.create({
          data: {
            expertProfileId,
            provider: account.provider,
            amountPaise: amount,
            status: shouldAutoApprove
              ? PayoutStatus.APPROVED
              : PayoutStatus.PENDING,
            method,
            batchId,
            payoutAccountId: account.id,
            idempotencyKey: draft.idempotencyKey,
            isInstant: draft.isInstant ?? false,
            createdBy: resolvedCreatedBy,
            approvedAt: shouldAutoApprove ? mintedAt : undefined,
            approvedBy: shouldAutoApprove ? "SYSTEM_AUTO_APPROVE" : undefined,
            holdGates,
            mustPayByAt: resolvePayoutMsmeDeadline(
              msmeProfile?.msmeStatus,
              msmeProfile?.writtenAgreementWithFamiliarise,
            ),
          },
        });

        await recoverDebtOnPayout(tx, {
          expertProfileId,
          payoutId: payout.id,
          amountPaise: amount,
          earningIds: picked.chosen.map((e) => e.id),
        });

        // Claim earnings READY → BATCHED; PAID transition only occurs at COMPLETED webhook.
        const linkResult = await tx.expertEarnings.updateMany({
          where: {
            id: { in: picked.chosen.map((e) => e.id) },
            ...batchableEarnings(),
          },
          data: {
            payoutId: payout.id,
            status: EarningStatus.BATCHED,
          },
        });

        if (linkResult.count !== picked.chosen.length) {
          throw new Error(
            `Payout linking race: expected ${picked.chosen.length} earnings, linked ${linkResult.count} for expert ${expertProfileId}. Rolling back.`,
          );
        }
        return {
          id: payout.id,
          amount,
          status: payout.status,
          leftPaise: picked.leftPaise,
        };
      },
      {
        isolationLevel: Prisma.TransactionIsolationLevel.Serializable,
        maxWait: 10_000,
        timeout: 15_000,
      },
    ),
  );
}

/** What a payout's recovery keeps once tax is withheld in full and the expert keeps ₹250 of `cashPaise`. */
function recoveryAfterTaxPaise(recoveredPaise: number, cashPaise: number) {
  return Math.min(
    recoveredPaise,
    recoverablePaise(cashPaise, PAYOUT_CONSTANTS.MINIMUM_PAYOUT_AMOUNT, 0),
  );
}

/**
 * The most a payout of these earnings may give to the expert's debt: all of it but the ₹250 minimum and
 * the most 194-O withholding its own gross can carry at the expert's rate (`mostOwnTdsPaise`).
 */
async function debtRecoverablePaise(
  db: PrismaLike,
  input: { expertProfileId: string; amountPaise: number; earningIds: string[] },
  at: Date,
): Promise<number> {
  const taxInfo = await db.expertTaxInfo.findUnique({
    where: { expertProfileId: input.expertProfileId },
    select: { panEncrypted: true, isPanVerified: true },
  });
  const grossPaise = await earningsGrossPaise(
    db,
    { id: { in: input.earningIds } },
    input.amountPaise,
  );
  const rate = await resolveEffectiveTdsRate(db, "194O", at);
  return recoverablePaise(
    input.amountPaise,
    PAYOUT_CONSTANTS.MINIMUM_PAYOUT_AMOUNT,
    mostOwnTdsPaise(grossPaise, expertPanOnFile(taxInfo), rate),
  );
}

/** Nets the expert's debt from a payout being built, inside its creation transaction; reads nothing more when nothing is owed. */
async function recoverDebtOnPayout(
  tx: Tx,
  input: {
    expertProfileId: string;
    payoutId: string;
    amountPaise: number;
    earningIds: string[];
  },
): Promise<number> {
  const payee = {
    rail: "EXPERT" as const,
    expertProfileId: input.expertProfileId,
  };
  if ((await outstandingClawbackPaise(tx, payee)) <= 0) return 0;
  return recoverClawbackOnPayout(tx, {
    payee,
    payoutId: input.payoutId,
    recoverablePaise: await debtRecoverablePaise(tx, input, new Date()),
  });
}

const RETRY_LOOKBACK_MS = 7 * 24 * 60 * 60_000;
const RETRY_CANDIDATES_PER_RUN = 50;

/** The pay one failed payout released that its retry takes. */
interface RetryableEarnings {
  earningIds: string[];
  paymentIds: string[];
  amountPaise: number;
}

/**
 * The earnings each failed payout released that its retry can still take, by that payout's id, and only where they
 * reach the smallest payout. The run's pick and the mint's transaction both read it, so neither can be looser.
 */
async function retryableEarnings(
  db: PrismaLike,
  where: Prisma.ExpertEarningsWhereInput,
): Promise<Map<string, RetryableEarnings>> {
  const rows = await db.expertEarnings.findMany({
    where: {
      releasedFromPayoutId: { not: null },
      ...where,
      ...batchableEarnings(),
    },
    select: {
      id: true,
      paymentId: true,
      releasedFromPayoutId: true,
      expertSharePaise: true,
      refundedSharePaise: true,
    },
  });
  const byPayout = new Map<string, RetryableEarnings>();
  for (const row of rows) {
    if (!row.releasedFromPayoutId) continue;
    const released = byPayout.get(row.releasedFromPayoutId) ?? {
      earningIds: [],
      paymentIds: [],
      amountPaise: 0,
    };
    released.earningIds.push(row.id);
    released.paymentIds.push(row.paymentId);
    released.amountPaise += Math.max(
      row.expertSharePaise - row.refundedSharePaise,
      0,
    );
    byPayout.set(row.releasedFromPayoutId, released);
  }
  for (const [payoutId, { amountPaise }] of byPayout) {
    if (amountPaise < PAYOUT_CONSTANTS.MINIMUM_PAYOUT_AMOUNT) {
      byPayout.delete(payoutId);
    }
  }
  return byPayout;
}

/** A failed payout RazorpayX itself failed transiently, still without a retry, and its earliest retry time has passed. */
function transientRetryDueWhere(now: Date): Prisma.ExpertPayoutWhereInput {
  return {
    failureClass: "TRANSIENT",
    // Failed, or returned before it completed: no money reached the payee.
    status: { in: [PayoutStatus.FAILED, PayoutStatus.REVERSED] },
    processedAt: null,
    providerPayoutId: { not: null },
    failureCode: { not: null },
    retriedBy: null,
    OR: TRANSIENT_RETRY_DELAYS_MS.map((delayMs, i) => ({
      attempt: i + 1,
      failedAt: { lte: new Date(now.getTime() - delayMs) },
    })),
  };
}

export interface TransientRetryRun {
  minted: number;
  /** Candidates whose transaction failed and rolled back; reported once per run, and the run went on. */
  failed: number;
  /** Picked failures no successor was minted for: something changed between the pick and their transaction. */
  skipped: number;
  /** The stop switch was on, so the step minted nothing more. */
  stopped: boolean;
}

/**
 * The one retry rule for a transient failure: a payout RazorpayX failed, or returned before it completed,
 * with a transient code gets one successor payout an hour after attempt 1 failed and six hours after
 * attempt 2 failed, never more than three attempts. Each successor is minted in its own Serializable
 * transaction from the READY earnings the failure released, to the same account, approved as its
 * predecessor was; the send then passes every gate a first send passes.
 */
export async function mintTransientRetries(opts: {
  limit: number;
  signal?: AbortSignal;
  now?: Date;
}): Promise<TransientRetryRun> {
  const now = opts.now ?? new Date();
  const since = new Date(now.getTime() - RETRY_LOOKBACK_MS);
  const run: TransientRetryRun = {
    minted: 0,
    failed: 0,
    skipped: 0,
    stopped: false,
  };
  // Everything the transaction refuses is left out before the limit, so failures that cannot be retried never fill it.
  const retryable = await retryableEarnings(prisma, {
    expertProfile: {
      payoutsPausedAt: null,
      payouts: {
        some: { ...transientRetryDueWhere(now), failedAt: { gte: since } },
      },
    },
  });
  if (retryable.size === 0) return run;
  // Of those: due, within a week, the expert not paused, the account still the verified default out of any hold.
  const [firstDelayMs, secondDelayMs] = TRANSIENT_RETRY_DELAYS_MS;
  const due = await prisma.$queryRaw<Array<{ id: string }>>`
    SELECT p."id"::text AS "id"
    FROM "ExpertPayout" p
    JOIN "PayoutAccount" a ON a."id" = p."payoutAccountId"
    JOIN "ExpertProfile" x ON x."id" = p."expertProfileId"
    WHERE p."id" = ANY(${[...retryable.keys()]}::uuid[])
      AND p."failureClass" = 'TRANSIENT'
      AND p."status" IN ('FAILED', 'REVERSED')
      AND p."processedAt" IS NULL
      AND p."providerPayoutId" IS NOT NULL
      AND p."failureCode" IS NOT NULL
      AND p."failedAt" >= ${since}::timestamptz
      AND ((p."attempt" = 1 AND p."failedAt" <= ${new Date(now.getTime() - firstDelayMs)}::timestamptz)
        OR (p."attempt" = 2 AND p."failedAt" <= ${new Date(now.getTime() - secondDelayMs)}::timestamptz))
      AND NOT EXISTS (SELECT 1 FROM "ExpertPayout" s WHERE s."retryOfPayoutId" = p."id")
      AND x."payoutsPausedAt" IS NULL
      AND a."isVerified" AND a."isDefault" AND a."payoutsFrozenAt" IS NULL
      AND (a."payoutsAllowedFromAt" IS NULL OR a."payoutsAllowedFromAt" <= ${now}::timestamptz)
    ORDER BY p."failedAt", p."id"
    LIMIT ${RETRY_CANDIDATES_PER_RUN}`;
  // One candidate that fails rolls back alone: the rest, and both senders after this step, still run.
  const failures = createRunFailureReporter("payments");
  try {
    for (const { id } of due) {
      if (opts.signal?.aborted || run.minted >= opts.limit) break;
      const outcome = await mintOneTransientRetry(id, now, failures);
      if (outcome === "stopped") {
        run.stopped = true;
        break;
      }
      run[outcome] += 1;
    }
  } finally {
    failures.flush();
  }
  return run;
}

/** One candidate's retry in its own Serializable transaction; a failure rolls back and joins the run's one report. */
async function mintOneTransientRetry(
  id: string,
  now: Date,
  failures: RunFailureReporter,
): Promise<"minted" | "skipped" | "stopped" | "failed"> {
  try {
    return await withSerializableRetry(() =>
      prisma.$transaction((tx) => mintTransientRetryTx(tx, id, now), {
        isolationLevel: Prisma.TransactionIsolationLevel.Serializable,
        maxWait: 10_000,
        timeout: 15_000,
      }),
    );
  } catch (err) {
    // Another run minted this payout's one retry first.
    if (
      isUniqueViolationOn(err, "retryOfPayoutId") ||
      isUniqueViolationOn(err, "idempotencyKey")
    ) {
      return "skipped";
    }
    failures.add("payout.retry-mint-failed", err, { payoutId: id });
    return "failed";
  }
}

async function mintTransientRetryTx(
  tx: Tx,
  predecessorId: string,
  now: Date,
): Promise<"minted" | "skipped" | "stopped"> {
  if ((await readPayoutControlsForMint(tx)).payoutsStopped) return "stopped";
  const failed = await tx.expertPayout.findFirst({
    where: { id: predecessorId, ...transientRetryDueWhere(now) },
  });
  if (!failed) return "skipped";
  // The pause is read under the expert row's share lock, as the mint reads it.
  await lockExpertRowForShare(tx, failed.expertProfileId);
  const expert = await tx.expertProfile.findUnique({
    where: { id: failed.expertProfileId },
    select: { payoutsPausedAt: true },
  });
  if (!expert || expert.payoutsPausedAt) return "skipped";
  // Only to the same account, while it is still the verified default and out of any cooling-off.
  const account = failed.payoutAccountId
    ? await tx.payoutAccount.findUnique({
        where: { id: failed.payoutAccountId },
      })
    : null;
  if (
    !account ||
    !account.isDefault ||
    !account.isVerified ||
    payoutAccountHold(account) !== null
  ) {
    return "skipped";
  }
  // The earnings this failure released and no other payout has taken since.
  const released = (
    await retryableEarnings(tx, {
      expertProfileId: failed.expertProfileId,
      releasedFromPayoutId: failed.id,
    })
  ).get(failed.id);
  if (!released) return "skipped";
  const { earningIds, paymentIds, amountPaise } = released;
  await lockPaymentsForMint(tx, paymentIds);

  // Approval carries over: the successor holds only earnings its predecessor was approved with, net of refunds since.
  const successor = await tx.expertPayout.create({
    data: {
      expertProfileId: failed.expertProfileId,
      provider: failed.provider,
      amountPaise,
      status: PayoutStatus.APPROVED,
      method: failed.method,
      batchId: failed.batchId,
      payoutAccountId: account.id,
      idempotencyKey: `retry_${failed.id}`,
      isInstant: failed.isInstant,
      createdBy: "SYSTEM_RETRY",
      approvedAt: failed.approvedAt,
      approvedBy: failed.approvedBy,
      holdGates: failed.holdGates,
      mustPayByAt: failed.mustPayByAt,
      attempt: failed.attempt + 1,
      retryOfPayoutId: failed.id,
    },
  });
  await recoverDebtOnPayout(tx, {
    expertProfileId: failed.expertProfileId,
    payoutId: successor.id,
    amountPaise,
    earningIds,
  });
  const linked = await tx.expertEarnings.updateMany({
    where: { id: { in: earningIds }, ...batchableEarnings() },
    data: { payoutId: successor.id, status: EarningStatus.BATCHED },
  });
  if (linked.count !== earningIds.length) {
    throw new Error(
      `Retry linking race: expected ${earningIds.length} earnings, linked ${linked.count} for payout ${failed.id}. Rolling back.`,
    );
  }
  return "minted";
}

/** A person approves a PENDING payout, its own creator included; refused while the expert is paused. */
export async function approvePayout(
  payoutId: string,
  adminUserId: string,
): Promise<void> {
  const existing = await prisma.expertPayout.findUnique({
    where: { id: payoutId },
    select: {
      expertProfileId: true,
      expertProfile: { select: { payoutsPausedAt: true } },
    },
  });
  if (!existing) {
    throw new Error(`Payout ${payoutId} not found`);
  }
  if (existing.expertProfile.payoutsPausedAt) {
    throw new PayoutExpertPausedError(existing.expertProfileId);
  }

  // CAS on PENDING so a concurrent reject cannot interleave into an unbacked APPROVED payout; the pause is
  // read again under the expert row's lock, which a pause's write also takes, so neither lands between.
  const claimed = await prisma.$transaction(async (tx) => {
    const [expert] = await tx.$queryRaw<
      Array<{ payoutsPausedAt: Date | null }>
    >`SELECT "payoutsPausedAt" FROM "ExpertProfile" WHERE "id" = ${existing.expertProfileId} FOR SHARE`;
    if (expert?.payoutsPausedAt) {
      throw new PayoutExpertPausedError(existing.expertProfileId);
    }
    return tx.expertPayout.updateMany({
      where: { id: payoutId, status: PayoutStatus.PENDING },
      data: {
        status: PayoutStatus.APPROVED,
        approvedAt: new Date(),
        approvedBy: adminUserId,
      },
    });
  });
  if (claimed.count === 0) {
    casMiss();
    const current = await prisma.expertPayout.findUnique({
      where: { id: payoutId },
      select: { status: true },
    });
    if (!current) {
      throw new Error(`Payout ${payoutId} not found`);
    }
    throw new Error(
      `Payout ${payoutId} cannot be approved (current status: ${current.status}). Only PENDING payouts can be approved.`,
    );
  }
}

type StagedExpertPayoutNotice = {
  userId?: string;
  payoutId: string;
  status: "COMPLETED" | "FAILED" | "REVERSED";
  amountPaise: number;
  currency: string;
  method?: string | null;
  reason?: string | null;
  /** The approved sentence for this failure; when set it replaces the generic wording. */
  message?: string;
  withheldText?: string;
  bell: StagedTrigger | null;
  emails: StagedRecipientEmail[];
  stagedInTx: boolean;
};

async function stageExpertPayoutNotice(
  tx: Tx,
  params: {
    userId?: string | null;
    expertProfileId?: string | null;
    payoutId: string;
    status: "COMPLETED" | "FAILED" | "REVERSED";
    amountPaise: number;
    currency: string;
    method?: string | null;
    reason?: string | null;
    withheldText?: string;
    /** The returned payout's account was frozen in this transaction. */
    accountPaused?: boolean;
    /** The approved sentence for this failure; when set it replaces the generic wording. */
    message?: string;
  },
): Promise<StagedExpertPayoutNotice> {
  const dashboardUrl = `${getAppUrl()}${goHref("expert", "earnings")}`;
  let resolvedUserId = params.userId ?? undefined;
  if (
    !resolvedUserId &&
    params.expertProfileId &&
    typeof tx.expertProfile?.findUnique === "function"
  ) {
    const profile = await tx.expertProfile.findUnique({
      where: { id: params.expertProfileId },
      select: { userId: true },
    });
    resolvedUserId = profile?.userId;
  }

  let bell: StagedTrigger | null = null;
  let emails: StagedRecipientEmail[] = [];
  let stagedInTx = false;

  if (resolvedUserId && typeof tx.notificationOutbox?.upsert === "function") {
    stagedInTx = true;
    if (params.status === "COMPLETED") {
      const triggered = await notifyPayoutProcessed(
        resolvedUserId,
        {
          amount: params.amountPaise,
          currency: params.currency,
          payoutId: params.payoutId,
          dashboardUrl,
        },
        { tx, entityRef: `consultantPayout:${params.payoutId}` },
      );
      bell = triggered?.staged ?? null;
    } else {
      const triggered = await notifyPayoutFailed(
        resolvedUserId,
        {
          amount: params.amountPaise,
          currency: params.currency,
          payoutId: params.payoutId,
          kind: params.status === "REVERSED" ? "REVERSED" : "FAILED",
          ...(params.reason ? { reason: params.reason } : {}),
          ...(params.accountPaused ? { accountPaused: true } : {}),
          ...(params.message ? { message: params.message } : {}),
          dashboardUrl,
        },
        {
          tx,
          entityRef: `consultantPayout:${params.payoutId}:${params.status}`,
        },
      );
      bell = triggered?.staged ?? null;
    }
  }

  if (
    resolvedUserId &&
    typeof tx.user?.findMany === "function" &&
    typeof tx.emailOutbox?.create === "function"
  ) {
    emails = await stagePayoutStatusEmail(tx, {
      userId: resolvedUserId,
      payoutId: params.payoutId,
      status: params.status,
      amountPaise: params.amountPaise,
      currency: params.currency,
      method: params.method,
      reason: params.reason,
      message: params.message,
      withheldText: params.withheldText,
      dashboardUrl,
    });
  }

  return {
    userId: resolvedUserId,
    payoutId: params.payoutId,
    status: params.status,
    amountPaise: params.amountPaise,
    currency: params.currency,
    method: params.method,
    reason: params.reason,
    message: params.message,
    withheldText: params.withheldText,
    bell,
    emails,
    stagedInTx,
  };
}

async function flushExpertPayoutNotice(
  notice: StagedExpertPayoutNotice | null,
): Promise<void> {
  if (!notice) return;
  try {
    const dashboardUrl = `${getAppUrl()}${goHref("expert", "earnings")}`;
    if (notice.stagedInTx) {
      await Promise.allSettled([
        ...(notice.bell ? [attemptTrigger(notice.bell)] : []),
        attemptStagedEmails(
          notice.emails,
          MONEY_EMAIL_TYPES.PAYOUT_STATUS,
          EMAIL_BUDGET_MS.REQUEST,
        ),
      ]);
      return;
    }

    if (!notice.userId) return;
    await Promise.allSettled([
      notice.status === "COMPLETED"
        ? notifyPayoutProcessed(notice.userId, {
            amount: notice.amountPaise,
            currency: notice.currency,
            payoutId: notice.payoutId,
            dashboardUrl,
          })
        : notifyPayoutFailed(notice.userId, {
            amount: notice.amountPaise,
            currency: notice.currency,
            payoutId: notice.payoutId,
            ...(notice.status === "REVERSED" ? { kind: "REVERSED" } : {}),
            ...(notice.reason ? { reason: notice.reason } : {}),
            ...(notice.message ? { message: notice.message } : {}),
            dashboardUrl,
          }),
      ...(notice.emails.length > 0
        ? [
            attemptStagedEmails(
              notice.emails,
              MONEY_EMAIL_TYPES.PAYOUT_STATUS,
              EMAIL_BUDGET_MS.REQUEST,
            ),
          ]
        : typeof prisma.user?.findMany === "function" &&
            typeof prisma.emailOutbox?.create === "function"
          ? [
              stagePayoutStatusEmail(prisma, {
                userId: notice.userId,
                payoutId: notice.payoutId,
                status: notice.status,
                amountPaise: notice.amountPaise,
                currency: notice.currency,
                method: notice.method,
                reason: notice.reason,
                message: notice.message,
                withheldText: notice.withheldText,
                dashboardUrl,
              }).then((rows) =>
                attemptStagedEmails(
                  rows,
                  MONEY_EMAIL_TYPES.PAYOUT_STATUS,
                  EMAIL_BUDGET_MS.REQUEST,
                ),
              ),
            ]
          : []),
    ]);
  } catch (error) {
    console.error("[payouts] Failed to deliver payout notice:", error);
    reportSentryError(error, { subsystem: "payments", level: "warning" });
  }
}

export async function rejectPayout(
  payoutId: string,
  reason: string,
): Promise<void> {
  let stagedNotice: StagedExpertPayoutNotice | null = null;
  await prisma.$transaction(async (tx) => {
    const claimed = await tx.expertPayout.updateMany({
      where: { id: payoutId, status: PayoutStatus.PENDING },
      data: {
        status: PayoutStatus.CANCELLED,
        failureReason: reason,
      },
    });
    if (claimed.count === 0) {
      casMiss();
      const current = await tx.expertPayout.findUnique({
        where: { id: payoutId },
        select: { status: true },
      });
      if (!current) {
        throw new Error("Payout not found");
      }
      throw new Error(
        `Payout ${payoutId} cannot be rejected (current status: ${current.status}). Only PENDING payouts can be rejected.`,
      );
    }

    await tx.expertEarnings.updateMany({
      where: { payoutId, status: EarningStatus.BATCHED },
      data: {
        payoutId: null,
        status: EarningStatus.READY,
      },
    });
    await releaseClawbackRecovery(tx, payoutId);

    const rejected = await tx.expertPayout.findUnique({
      where: { id: payoutId },
      select: {
        amountPaise: true,
        method: true,
        expertProfile: { select: { userId: true } },
      },
    });
    if (rejected?.expertProfile?.userId) {
      stagedNotice = await stageExpertPayoutNotice(tx, {
        userId: rejected.expertProfile.userId,
        payoutId,
        status: "FAILED",
        amountPaise: Number(rejected.amountPaise),
        currency: SETTLEMENT_CURRENCY,
        method: rejected.method,
        reason,
      });
    }
  });

  await flushExpertPayoutNotice(stagedNotice);
}

const PAYOUT_PROCESS_LOCK_KEY = "lock:payout_processing";
const PAYOUT_PROCESS_LOCK_TTL = 35 * 60_000;

const APPROVED_PAYOUT_INCLUDE = {
  payoutAccount: true,
  expertProfile: {
    include: {
      // Only for a payout minted before the snapshot existed (payoutAccountId null).
      payoutAccounts: { where: { isDefault: true, isVerified: true } },
      user: true,
    },
  },
} satisfies Prisma.ExpertPayoutInclude;

type PayoutDestination = {
  razorpayFundAccId: string | null;
  accountType: string;
  isVerified: boolean;
  nameCheck: DefaultAccountState["nameCheck"];
  payoutsAllowedFromAt: Date | null;
  payoutsFrozenAt: Date | null;
  updatedAt?: Date;
};

/**
 * The snapshotted account, or for a pre-snapshot payout the current default,
 * which must also be out of cooling-off. Null when neither may be paid.
 */
function payableDestination(payout: {
  payoutAccount: PayoutDestination | null;
  expertProfile: { payoutAccounts?: PayoutDestination[] };
}): PayoutDestination | null {
  const snapshot = payout.payoutAccount;
  if (snapshot) {
    return snapshot.isVerified && !snapshot.payoutsFrozenAt ? snapshot : null;
  }
  const fallback = payout.expertProfile.payoutAccounts?.[0] ?? null;
  return fallback?.isVerified && payoutAccountHold(fallback) === null
    ? fallback
    : null;
}

/** Execution bounds for an on-demand request run within Lambda timeout limits. */
export const REQUEST_PAYOUT_RUN_BOUNDS = {
  budgetMs: 20_000,
  lockTtlMs: 2 * 60_000,
} as const;

/** APPROVED expert payouts still under the retry cap; the disbursement run's cohort. */
export const APPROVED_PAYOUT_WHERE = {
  status: PayoutStatus.APPROVED,
  retryCount: { lt: PAYOUT_CONSTANTS.MAX_RETRY_ATTEMPTS },
} satisfies Prisma.ExpertPayoutWhereInput;

/** Which of these payouts hold practice money, so their send gate fails them. */
async function practicePayoutIds(
  ids: readonly string[],
): Promise<ReadonlySet<string>> {
  const practice = practicePaymentWhere();
  if (!practice || ids.length === 0) return new Set();
  const rows = await prisma.expertPayout.findMany({
    where: { id: { in: [...ids] }, earnings: { some: { payment: practice } } },
    select: { id: true },
  });
  return new Set(rows.map((r) => r.id));
}

/** How many more disbursements a run with this `limit` may start; undefined when it has none. */
const startsLeft = (limit: number | undefined, results: PayoutResult[]) =>
  limit === undefined
    ? undefined
    : Math.max(limit - results.filter((r) => !r.skipped).length, 0);

export async function processApprovedPayouts(
  opts: {
    budgetMs?: number;
    lockTtlMs?: number;
    /** Caps the disbursements one run starts; skipped rows do not count, and what it starts stays within a total the balance read covers. */
    limit?: number;
    /** The run's lease; once it aborts no further disbursement starts. */
    signal?: AbortSignal;
  } = {},
): Promise<PayoutResult[]> {
  const startedAt = Date.now();
  // Fail closed when Redis is mocked or unreachable before checking the live-payouts flag.
  if (isMockRedis()) {
    throw new CronLockUnavailableError("process-payouts");
  }
  const redisHealthy = await redisAnswersInTime();
  if (!redisHealthy) {
    throw new CronLockUnavailableError("process-payouts");
  }

  if (!ENABLE_LIVE_PAYOUTS) {
    console.warn(
      "[Payouts] ENABLE_LIVE_PAYOUTS is off — holding approved expert payouts.",
    );
    return [];
  }
  // Each claim reads the controls again; this read spares a stopped run the balance call and plans the caps.
  const controls = await readPayoutControls(prisma);
  if (controls.payoutsStopped) {
    console.warn(
      "[Payouts] Payouts are stopped — holding approved expert payouts.",
    );
    return [];
  }

  const lockToken = await acquireLock(
    PAYOUT_PROCESS_LOCK_KEY,
    opts.lockTtlMs ?? PAYOUT_PROCESS_LOCK_TTL,
  );
  if (!lockToken) {
    console.warn(
      "[Payouts] Payout processing is already in progress. Skipping.",
    );
    return [];
  }

  // What holds or fails a payout is reported once per run, each payout named in the sample.
  const failures = createRunFailureReporter("payments");
  try {
    const approvedPayouts = await prisma.expertPayout.findMany({
      where: APPROVED_PAYOUT_WHERE,
      include: APPROVED_PAYOUT_INCLUDE,
      orderBy: [{ approvedAt: "asc" }, { createdAt: "asc" }],
    });

    // A paused expert's payouts are skipped up front: no start, no cap headroom, no balance share.
    const results: PayoutResult[] = [];
    const disbursable: typeof approvedPayouts = [];
    // Nor does one that holds practice money: its gate fails it, whatever the balance, so it runs first.
    const practice = await practicePayoutIds(approvedPayouts.map((p) => p.id));
    const failedPractice: PayoutResult[] = [];
    // Nor does one the gate would hold for money owed on a payment: it is reported and passed.
    const held = await moneyHeldPayouts(
      "expert",
      approvedPayouts
        .filter((p) => !p.expertProfile.payoutsPausedAt && !practice.has(p.id))
        .map((p) => p.id),
    );
    for (const payout of approvedPayouts) {
      const hold = held.get(payout.id);
      if (payout.expertProfile.payoutsPausedAt) {
        results.push({ payoutId: payout.id, success: false, skipped: true });
      } else if (practice.has(payout.id)) {
        const outOfTime =
          opts.budgetMs !== undefined &&
          Date.now() - startedAt >= opts.budgetMs;
        if (!opts.signal?.aborted && !outOfTime) {
          failedPractice.push(
            await processSinglePayout(payout, failures, opts.signal),
          );
        }
      } else if (hold) {
        noteMoneyHold(failures, payout.id, hold);
        results.push({ payoutId: payout.id, success: false, skipped: true });
      } else {
        disbursable.push(payout);
      }
    }

    // A payout a daily cap will hold takes no start and no share of the balance check.
    const planCapWaits = (rest: typeof disbursable) =>
      plannedDailyCapWaits(
        prisma,
        rest.map((p) => ({
          id: p.id,
          expertProfileId: p.expertProfileId,
          amountPaise: p.amountPaise,
          dailyCapBypassed: Boolean(p.dailyCapBypassedAt),
        })),
        controls,
        new Date(),
      );
    let plannedCapWaits = await planCapWaits(disbursable);
    // The balance must cover what this run can disburse: the oldest `limit` rows the caps let go, or all of them.
    const goingPaise = (rest: typeof disbursable, starts: number | undefined) =>
      rest
        .filter((p) => !plannedCapWaits.has(p.id))
        .slice(0, starts)
        .reduce((s, p) => s + p.amountPaise, 0);
    let batchTotalPaise = goingPaise(disbursable, opts.limit);
    const preflight = await assertPayoutBalance(batchTotalPaise);
    if (!preflight.ok) {
      console.warn(`[Payouts] Holding approved batch — ${preflight.reason}`);
      return failedPractice;
    }

    // A held payout is passed, so it never blocks the ones behind it; the amounts started never pass a total the balance read covers.
    let startedPaise = 0;
    const capWaits: Array<{ payoutId: string; amountPaise: number }> = [];
    const capsBiting = new Set<DailyPayoutCap>();
    for (const [index, payout] of disbursable.entries()) {
      if (opts.signal?.aborted) break;
      if (
        opts.budgetMs !== undefined &&
        Date.now() - startedAt >= opts.budgetMs
      ) {
        console.warn(
          `[Payouts] Run budget spent; ${approvedPayouts.length - results.length} approved payout(s) left for the next run`,
        );
        break;
      }
      const plannedCaps = plannedCapWaits.get(payout.id);
      if (plannedCaps) {
        results.push({
          payoutId: payout.id,
          success: false,
          skipped: true,
          capWait: { caps: plannedCaps, amountPaise: payout.amountPaise },
        });
        capWaits.push({ payoutId: payout.id, amountPaise: payout.amountPaise });
        for (const cap of plannedCaps) capsBiting.add(cap);
        continue;
      }
      if (
        opts.limit !== undefined &&
        results.filter((r) => !r.skipped).length >= opts.limit
      ) {
        break;
      }
      if (startedPaise + payout.amountPaise > batchTotalPaise) {
        // A row the check summed that did not start (a dispute or refund hold) gives its share back: what the
        // run can still send is summed again and checked against the balance already read, with no new call.
        const wantedPaise =
          startedPaise +
          goingPaise(disbursable.slice(index), startsLeft(opts.limit, results));
        if (
          typeof preflight.balancePaise !== "number" ||
          wantedPaise > preflight.balancePaise
        ) {
          continue;
        }
        batchTotalPaise = wantedPaise;
      }
      const result = await processSinglePayout(payout, failures, opts.signal);
      results.push(result);
      if (!result.skipped) startedPaise += payout.amountPaise;
      if (result.capWait) {
        capWaits.push({ payoutId: payout.id, amountPaise: payout.amountPaise });
        for (const cap of result.capWait.caps) capsBiting.add(cap);
      }
      // A payout that did not go gives back the headroom the plan gave it: the rest are planned again from the day's totals,
      // and a larger total they may now start is checked against the balance before it counts.
      const rest = disbursable.slice(index + 1);
      if (!result.success && rest.some((p) => plannedCapWaits.has(p.id))) {
        plannedCapWaits = await planCapWaits(rest);
        const wantedPaise =
          startedPaise + goingPaise(rest, startsLeft(opts.limit, results));
        if (
          wantedPaise > batchTotalPaise &&
          (await assertPayoutBalance(wantedPaise)).ok
        ) {
          batchTotalPaise = wantedPaise;
        }
      }
    }

    // One report per run for everything a daily cap holds, never one per payout.
    if (capWaits.length > 0) {
      failures.add(
        "payout.held-by-daily-cap",
        new Error("Approved payouts wait for a daily payout cap"),
        {
          waiting: capWaits.length,
          totalPaise: capWaits.reduce((s, w) => s + w.amountPaise, 0),
          caps: [...capsBiting],
          payoutIds: capWaits.slice(0, 10).map((w) => w.payoutId),
        },
        { level: "warning" },
      );
    }

    return [...failedPractice, ...results];
  } finally {
    failures.flush();
    await releaseLock(PAYOUT_PROCESS_LOCK_KEY, lockToken);
  }
}

export type InstantPayoutErrorCode =
  | "PAYOUTS_DISABLED"
  | "PAYOUTS_PAUSED"
  | "PAYOUT_NOT_ELIGIBLE"
  | "NOTHING_AVAILABLE"
  | "PAYOUT_BUSY"
  | "INSTANT_ALREADY_TODAY";

// The payee gets one answer for the stop switch and their own pause; only the server log names which.
function instantPayoutsHeld(
  expertProfileId: string,
  cause: "payouts are stopped" | "this expert's payouts are paused",
): InstantPayoutError {
  console.warn(
    `[Payouts] Get paid now refused for ${expertProfileId}: ${cause}`,
  );
  return new InstantPayoutError("PAYOUTS_PAUSED", PAYOUTS_PAUSED_MESSAGE, 409);
}

export class InstantPayoutError extends Refusal {
  constructor(
    code: InstantPayoutErrorCode,
    userMessage: string,
    httpStatus: number,
    readonly reason: PayoutEligibilityReason | null = null,
  ) {
    super({ code, userMessage, httpStatus, context: { reason } });
    this.name = "InstantPayoutError";
  }
}

const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000;

export function instantPayoutIdempotencyKey(
  expertProfileId: string,
  now: Date = new Date(),
): string {
  const istDay = new Date(now.getTime() + IST_OFFSET_MS)
    .toISOString()
    .slice(0, 10)
    .replaceAll("-", "");
  return `instant_${expertProfileId}_${istDay}`;
}

export function nextIstMidnight(now: Date = new Date()): Date {
  const ist = new Date(now.getTime() + IST_OFFSET_MS);
  return new Date(
    Date.UTC(ist.getUTCFullYear(), ist.getUTCMonth(), ist.getUTCDate() + 1) -
      IST_OFFSET_MS,
  );
}

/** Where "Get paid now" left the payout, as the expert is told it; never a gate, a cap or a run's internals. */
export type InstantPayoutStatus =
  "SENDING" | "AWAITING_APPROVAL" | "WAITING_TO_SEND" | "NOT_SENT";

export interface InstantPayoutOutcome {
  payoutId: string;
  amountPaise: number;
  awaitingApproval: boolean;
  status: InstantPayoutStatus;
  /** While SENDING, what was submitted to the bank after tax and recovery; null otherwise or when unknown. */
  sendingPaise: number | null;
}

/** Refuses "Get paid now" and its preview alike while payouts are stopped or the expert is paused. */
async function assertInstantPayoutsOpen(
  expertProfileId: string,
): Promise<void> {
  if ((await readPayoutControls(prisma)).payoutsStopped) {
    throw instantPayoutsHeld(expertProfileId, "payouts are stopped");
  }
  const paused = await prisma.expertProfile.findUnique({
    where: { id: expertProfileId },
    select: { payoutsPausedAt: true },
  });
  if (paused?.payoutsPausedAt) {
    throw instantPayoutsHeld(
      expertProfileId,
      "this expert's payouts are paused",
    );
  }
}

/** The payout's state after the request, read from its row: a terminal status first, then a request that started, then waiting. */
async function instantPayoutStatus(
  payoutId: string,
): Promise<Pick<InstantPayoutOutcome, "status" | "sendingPaise">> {
  const row = await prisma.expertPayout.findUnique({
    where: { id: payoutId },
    select: {
      status: true,
      sendStartedAt: true,
      providerPayoutId: true,
      netAmountPaise: true,
    },
  });
  const waiting = { sendingPaise: null };
  switch (row?.status) {
    case PayoutStatus.PENDING:
      return { status: "AWAITING_APPROVAL", ...waiting };
    case PayoutStatus.APPROVED:
      return { status: "WAITING_TO_SEND", ...waiting };
    case PayoutStatus.COMPLETED:
      return { status: "SENDING", sendingPaise: row.netAmountPaise };
    case PayoutStatus.PROCESSING:
      return row.sendStartedAt !== null || row.providerPayoutId !== null
        ? { status: "SENDING", sendingPaise: row.netAmountPaise }
        : { status: "WAITING_TO_SEND", ...waiting };
    default:
      return { status: "NOT_SENT", ...waiting };
  }
}

export async function createInstantPayout(
  expertProfileId: string,
  now: Date = new Date(),
  opts?: { createdBy?: string },
): Promise<InstantPayoutOutcome> {
  if (!ENABLE_LIVE_PAYOUTS || goLiveProblem() !== null) {
    throw new InstantPayoutError(
      "PAYOUTS_DISABLED",
      "Payouts are not switched on yet.",
      503,
    );
  }
  await assertInstantPayoutsOpen(expertProfileId);
  const eligibility = await checkPayoutEligibility(expertProfileId);
  if (eligibility.readyAmount <= 0) {
    throw new InstantPayoutError(
      "NOTHING_AVAILABLE",
      "There is nothing available to pay out right now.",
      409,
    );
  }
  if (eligibility.reason) {
    throw new InstantPayoutError(
      "PAYOUT_NOT_ELIGIBLE",
      "This account cannot receive a payout yet.",
      409,
      eligibility.reason,
    );
  }

  if (isMockRedis() || !(await redisAnswersInTime())) {
    throw new CronLockUnavailableError("create-payout-batch");
  }
  const lockToken = await acquireLock(
    PAYOUT_BATCH_LOCK_KEY,
    PAYOUT_BATCH_LOCK_TTL,
  );
  if (!lockToken) {
    throw new InstantPayoutError(
      "PAYOUT_BUSY",
      "A payout run is in progress — try again in a few minutes",
      409,
    );
  }

  let minted: Awaited<ReturnType<typeof mintExpertPayout>>;
  try {
    minted = await mintExpertPayout({
      expertProfileId,
      // Random v4, not newId(): the batch label keeps 8 random hex digits, and a v7 starts with the clock.
      batchId: `instant_${Date.now()}_${randomUUID().slice(0, 8)}`,
      idempotencyKey: instantPayoutIdempotencyKey(expertProfileId, now),
      isInstant: true,
      createdBy: opts?.createdBy,
    });
  } catch (error) {
    if (error instanceof PayoutCreationStoppedError) {
      throw instantPayoutsHeld(expertProfileId, "payouts are stopped");
    }
    if (error instanceof PayoutExpertPausedError) {
      throw instantPayoutsHeld(
        expertProfileId,
        "this expert's payouts are paused",
      );
    }
    if (isUniqueViolation(error)) {
      throw new InstantPayoutError(
        "INSTANT_ALREADY_TODAY",
        "You have already used today's instant payout. The next one opens at midnight IST.",
        409,
      );
    }
    throw error;
  } finally {
    await releaseLock(PAYOUT_BATCH_LOCK_KEY, lockToken);
  }
  if (!minted) {
    throw new InstantPayoutError(
      "NOTHING_AVAILABLE",
      "There is nothing available to pay out right now.",
      409,
    );
  }

  const awaitingApproval = minted.status !== PayoutStatus.APPROVED;
  if (!awaitingApproval) {
    await processPayoutById(minted.id).catch((error: unknown) => {
      reportSentryError(error, { subsystem: "payments", level: "warning" });
      return null;
    });
  }
  return {
    payoutId: minted.id,
    amountPaise: minted.amount,
    awaitingApproval,
    ...(await instantPayoutStatus(minted.id)),
  };
}

export async function processPayoutById(
  payoutId: string,
): Promise<PayoutResult | null> {
  if (isMockRedis() || !(await redisAnswersInTime())) {
    throw new CronLockUnavailableError("process-payouts");
  }
  if (!ENABLE_LIVE_PAYOUTS) return null;
  const lockToken = await acquireLock(
    PAYOUT_PROCESS_LOCK_KEY,
    PAYOUT_PROCESS_LOCK_TTL,
  );
  if (!lockToken) return null;

  const failures = createRunFailureReporter("payments");
  try {
    const payout = await prisma.expertPayout.findFirst({
      where: { id: payoutId, status: PayoutStatus.APPROVED },
      include: APPROVED_PAYOUT_INCLUDE,
    });
    if (!payout) return null;
    // Its gate fails it and sends nothing, so no balance is asked for.
    if ((await practicePayoutIds([payoutId])).has(payoutId)) {
      return await processSinglePayout(payout, failures);
    }
    const preflight = await assertPayoutBalance(payout.amountPaise);
    if (!preflight.ok) {
      console.warn(
        `[Payouts] Holding payout ${payoutId} — ${preflight.reason}`,
      );
      return {
        payoutId,
        success: false,
        skipped: true,
        error: preflight.reason,
      };
    }
    return await processSinglePayout(payout, failures);
  } finally {
    failures.flush();
    await releaseLock(PAYOUT_PROCESS_LOCK_KEY, lockToken);
  }
}

export interface InstantPayoutPreview {
  readyPaise: number;
  /** What this payout takes now under the cap per payout; 0 when it would be below the smallest payout. */
  payoutPaise: number;
  /** READY earnings the cap per payout leaves for a later payout. */
  laterPaise: number;
  /** A person checks this payout before it is sent; never says why. */
  awaitingApproval: boolean;
  tdsEstimatePaise: number;
  /** An earlier clawback this payout would net back; 0 when none is owed. */
  recoveryPaise: number;
  netPaise: number;
  label: string;
  nextAllowedAt: Date | null;
  reason: PayoutEligibilityReason | null;
}

/** What "Get paid now" would mint now: the mint's own earnings selection and gates, priced as the send prices it. */
export async function previewInstantPayout(
  expertProfileId: string,
  now: Date = new Date(),
): Promise<InstantPayoutPreview> {
  await assertInstantPayoutsOpen(expertProfileId);
  const [eligibility, usedToday, taxInfo, controls, account] =
    await Promise.all([
      checkPayoutEligibility(expertProfileId),
      prisma.expertPayout.findUnique({
        where: {
          idempotencyKey: instantPayoutIdempotencyKey(expertProfileId, now),
        },
        select: { id: true },
      }),
      prisma.expertTaxInfo.findUnique({
        where: { expertProfileId },
        select: {
          panEncrypted: true,
          isPanVerified: true,
          taxEntityType: true,
        },
      }),
      readPayoutControls(prisma),
      prisma.payoutAccount.findFirst({
        where: {
          expertProfileId,
          isDefault: true,
          isVerified: true,
        },
      }),
    ]);
  const readyPaise = Math.max(eligibility.readyAmount, 0);
  const picked = await payoutEarningsSelection(
    prisma,
    expertProfileId,
    controls.perPayoutCapPaise,
  );
  const payoutPaise = picked?.amountPaise ?? 0;
  const owedPaise = await outstandingClawbackPaise(prisma, {
    rail: "EXPERT",
    expertProfileId,
  });
  // The mint's own ceiling; the send then gives back what tax and the ₹250 need.
  const mintRecoveryPaise =
    picked && owedPaise > 0
      ? Math.min(
          owedPaise,
          await debtRecoverablePaise(
            prisma,
            {
              expertProfileId,
              amountPaise: payoutPaise,
              earningIds: picked.chosen.map((e) => e.id),
            },
            now,
          ),
        )
      : 0;
  // Same planner as processSinglePayout, on the earnings the mint takes, so the preview matches the payout.
  const plan = picked
    ? await planExpertPayoutTds(prisma, {
        expertProfileId,
        payoutId: null,
        netSharePaise: payoutPaise,
        grossThisPayoutPaise: await earningsGrossPaise(
          prisma,
          { id: { in: picked.chosen.map((e) => e.id) } },
          payoutPaise,
        ),
        capacityPaise: payoutPaise,
        financialYear: getIndianFinancialYear(now),
        cumulativeBeforePayout: await getCurrentFYCumulativePayments(
          expertProfileId,
          getIndianFinancialYear(now),
        ),
        taxInfo,
        resolvedRate: await resolveEffectiveTdsRate(prisma, "194O", now),
        allowCatchUp: true,
      })
    : null;
  const tdsEstimatePaise = plan?.withholdPaise ?? 0;
  const recoveryPaise = recoveryAfterTaxPaise(
    mintRecoveryPaise,
    payoutPaise - tdsEstimatePaise + (plan?.creditPaise ?? 0),
  );
  const awaitingApproval =
    picked !== null &&
    account !== null &&
    (
      await expertPayoutHoldGates(prisma, {
        expertProfileId,
        picked,
        controls,
        account,
        mintedAt: now,
      })
    ).length > 0;
  return {
    readyPaise,
    payoutPaise,
    laterPaise: picked?.leftPaise ?? 0,
    awaitingApproval,
    tdsEstimatePaise,
    recoveryPaise,
    netPaise:
      payoutPaise - tdsEstimatePaise - recoveryPaise + (plan?.creditPaise ?? 0),
    label: "Free · once a day",
    nextAllowedAt: usedToday ? nextIstMidnight(now) : null,
    reason: eligibility.reason,
  };
}

type ClaimGateOutcome =
  | { kind: "money_held"; hold: MoneyHold }
  | {
      kind: "shortfall";
      owedPaise: number;
      shortfallReason: string;
      notice: StagedExpertPayoutNotice | null;
    }
  /** A gate other than money owed holds the payout APPROVED. */
  | { kind: "held"; reason: string }
  /** Sending it would cross a daily cap: it stays APPROVED for a later IST day. */
  | { kind: "cap_held"; caps: DailyPayoutCap[] }
  | { kind: "already_claimed" }
  | { kind: "claimed"; admittedAt: Date };

/** The expert rail's platform hold: the stop switch, or an administrator's pause of the expert. */
async function expertSendHeld(
  db: PrismaLike,
  expertProfileId: string,
  controls?: PayoutControls,
): Promise<boolean> {
  if ((controls ?? (await readPayoutControls(db))).payoutsStopped) return true;
  const profile = await db.expertProfile.findUnique({
    where: { id: expertProfileId },
    select: { payoutsPausedAt: true },
  });
  return Boolean(profile?.payoutsPausedAt);
}

/** The payout a first send claims, as the claim gate reads it. */
type ClaimCandidate = {
  id: string;
  expertProfileId: string;
  amountPaise: number;
  /** An administrator let it go over the day's caps. */
  dailyCapBypassed: boolean;
};

async function runExpertPayoutClaimGate(
  db: PrismaLike,
  payout: ClaimCandidate,
): Promise<ClaimGateOutcome> {
  const { id: payoutId, amountPaise: amount } = payout;
  const controls = await readPayoutControls(db);
  // The first send reads its destination after the claim, where a refusal fails the claimed row.
  const verdict = await decidePayoutSend({
    livePayoutsEnabled: ENABLE_LIVE_PAYOUTS,
    platformHeld: () => expertSendHeld(db, payout.expertProfileId, controls),
    destination: async () => ({ kind: "ok" }),
    ...expertMoneyChecks(db, payoutId, amount),
  });
  if (verdict.kind === "hold") {
    return verdict.hold === "DISPUTE" ||
      verdict.hold === "REFUND" ||
      verdict.hold === "MEMBER_OVERAGE"
      ? { kind: "money_held", hold: verdict.hold }
      : { kind: "held", reason: verdict.reason };
  }
  if (verdict.kind === "fail") {
    // Nothing was sent: the payout fails from APPROVED, its earnings return, and the expert is told in the same transaction.
    const failed = await failUnsentExpertPayoutTx(
      db,
      payoutId,
      { status: PayoutStatus.APPROVED },
      verdict.reason,
    );
    return {
      kind: "shortfall",
      owedPaise: verdict.owedPaise ?? 0,
      shortfallReason: verdict.reason,
      notice: failed?.notice ?? null,
    };
  }

  // The admission instant is the database's clock in the claim's own transaction: the caps check its IST day,
  // the claim records it, and the first send is dated on it.
  const admittedAt = await databaseNow(db);
  if (!payout.dailyCapBypassed) {
    const caps = await dailyCapsCrossed(db, {
      expertProfileId: payout.expertProfileId,
      amountPaise: amount,
      controls,
      now: admittedAt,
    });
    if (caps.length > 0) {
      return { kind: "cap_held", caps: caps.map(({ cap }) => cap) };
    }
  }

  // Only a payout with nothing staged is ever APPROVED, so the claim finds no TDS stamp to clear.
  const claimed = await db.expertPayout.updateMany({
    where: { id: payoutId, status: PayoutStatus.APPROVED },
    data: {
      status: PayoutStatus.PROCESSING,
      dailyCapAdmittedAt: admittedAt,
    },
  });
  if (claimed.count === 0) {
    casMiss();
    return { kind: "already_claimed" };
  }
  return { kind: "claimed", admittedAt };
}

/** How a run reports a payout held for money owed on an earning's payment: the op, and why. */
const MONEY_HOLD_REPORTS: Record<MoneyHold, { op: string; why: string }> = {
  DISPUTE: {
    op: "payout.held-by-dispute",
    why: "an earning's payment has a live dispute",
  },
  REFUND: {
    op: "payout.held-by-refund",
    why: "an earning's payment has a refund in flight, owed or left to a person",
  },
  MEMBER_OVERAGE: {
    op: "payout.held-by-member-overage",
    why: "an earning's payment has a member overage still unpaid",
  },
};

function noteMoneyHold(
  failures: RunFailureReporter,
  payoutId: string,
  hold: MoneyHold,
): void {
  const { op, why } = MONEY_HOLD_REPORTS[hold];
  console.warn(`[Payouts] Payout ${payoutId} blocked — ${why}`);
  failures.add(
    op,
    new Error(`Payout held: ${why}`),
    { payoutId },
    {
      expected: true,
    },
  );
}

async function claimExpertPayoutForDisbursement(
  payout: ClaimCandidate,
  failures: RunFailureReporter,
): Promise<{ blocked: PayoutResult } | { admittedAt: Date }> {
  const { id: payoutId, amountPaise: amount } = payout;
  const claimOutcome =
    typeof prisma.$transaction === "function"
      ? await withSerializableRetry(
          () =>
            prisma.$transaction((tx) => runExpertPayoutClaimGate(tx, payout), {
              isolationLevel: Prisma.TransactionIsolationLevel.Serializable,
            }),
          1,
        )
      : await runExpertPayoutClaimGate(prisma, payout);

  if (claimOutcome.kind === "money_held") {
    noteMoneyHold(failures, payoutId, claimOutcome.hold);
    return { blocked: { payoutId, success: false, skipped: true } };
  }
  if (claimOutcome.kind === "held") {
    console.warn(`[Payouts] Payout ${payoutId} held — ${claimOutcome.reason}`);
    return { blocked: { payoutId, success: false, skipped: true } };
  }
  if (claimOutcome.kind === "cap_held") {
    console.warn(
      `[Payouts] Payout ${payoutId} waits — it would cross ${claimOutcome.caps.join(" and ")}`,
    );
    return {
      blocked: {
        payoutId,
        success: false,
        skipped: true,
        capWait: { caps: claimOutcome.caps, amountPaise: amount },
      },
    };
  }
  if (claimOutcome.kind === "shortfall") {
    console.warn(
      `[Payouts] Payout ${payoutId} failed — ${claimOutcome.shortfallReason}`,
    );
    await flushExpertPayoutNotice(claimOutcome.notice);
    reportFailedUnsent(failures, claimOutcome.shortfallReason, {
      payoutId,
      owedPaise: claimOutcome.owedPaise,
      amount,
    });
    return {
      blocked: {
        payoutId,
        success: false,
        error: claimOutcome.shortfallReason,
      },
    };
  }
  if (claimOutcome.kind === "already_claimed") {
    console.warn(
      `[Payouts] Payout ${payoutId} already claimed by a concurrent run — skipping`,
    );
    failures.add(
      "payout.claim-lost",
      new Error("Payout claim lost to a concurrent run"),
      { payoutId },
      { expected: true },
    );
    return { blocked: { payoutId, success: false, skipped: true } };
  }
  return { admittedAt: claimOutcome.admittedAt };
}

async function handleProcessSinglePayoutError(
  payoutId: string,
  error: unknown,
  providerPayoutId: string | undefined,
  submittedToGateway: boolean,
  failures: RunFailureReporter,
): Promise<PayoutResult> {
  const errorMessage = error instanceof Error ? error.message : "Unknown error";

  // If the gateway already accepted the transfer, quarantine in PROCESSING with earnings linked to prevent double-disbursement.
  if (providerPayoutId) {
    try {
      await prisma.expertPayout.updateMany({
        where: { id: payoutId, providerPayoutId: null },
        data: {
          providerPayoutId,
          failureReason:
            `Gateway accepted (${providerPayoutId}); post-submit DB write failed, awaiting reconcile: ${errorMessage}`.slice(
              0,
              500,
            ),
        },
      });
    } catch (persistErr) {
      console.error(
        `[payout-service] CRITICAL: gateway accepted ${providerPayoutId} but DB persist failed twice for payout ${payoutId}; manual reconcile required`,
        persistErr,
      );
      failures.add(
        "payout.gateway-accepted-persist-failed",
        persistErr,
        { payoutId, providerPayoutId },
        { level: "fatal" },
      );
    }
    console.error(
      `⚠️ Payout ${payoutId}: gateway accepted ${providerPayoutId} but DB write failed — quarantined PROCESSING (NOT failed) to avoid double-pay`,
    );
    failures.add(
      "payout.gateway-accepted-db-write-failed",
      new Error("Gateway accepted a payout whose database write failed"),
      { payoutId, providerPayoutId },
    );
    return {
      payoutId,
      success: false,
      providerPayoutId,
      error: `gateway-accepted-db-write-failed: ${errorMessage}`,
    };
  }

  // If the request left and the error is not a definitive 4xx rejection, stay PROCESSING for reference-id reconciliation.
  if (
    submittedToGateway &&
    classifyGatewaySubmissionError(error) === "TRANSIENT_OR_UNKNOWN"
  ) {
    try {
      await prisma.expertPayout.updateMany({
        where: {
          id: payoutId,
          status: PayoutStatus.PROCESSING,
          providerPayoutId: null,
        },
        data: {
          failureReason:
            `Gateway outcome unknown; awaiting reconcile by reference id: ${errorMessage}`.slice(
              0,
              500,
            ),
        },
      });
    } catch (noteErr) {
      failures.add(
        "payout.unknown-outcome-note-failed",
        noteErr,
        { payoutId },
        { level: "warning" },
      );
    }
    failures.add(
      "payout.gateway-outcome-unknown",
      error,
      { payoutId },
      { level: "warning" },
    );
    return {
      payoutId,
      success: false,
      error: `gateway-outcome-unknown: ${errorMessage}`,
    };
  }

  // Never submitted or definitively rejected: CAS transition PROCESSING → FAILED and release BATCHED earnings back to READY.
  // A payout parked meanwhile is left to the operator.
  let stagedNotice: StagedExpertPayoutNotice | null = null;
  await prisma.$transaction(async (tx) => {
    const failed = await tx.expertPayout.updateMany({
      where: { id: payoutId, status: PayoutStatus.PROCESSING, ...NOT_PARKED },
      data: {
        status: PayoutStatus.FAILED,
        failureReason: errorMessage.slice(0, 500),
        retryCount: { increment: 1 },
        // A refused send can still complete at the gateway, so it is never retried as a new payout.
        ...failureFields(LOCAL_FAILURE),
      },
    });
    if (failed.count === 0) return;

    await returnExpertShares(tx, payoutId);
    await releaseClawbackRecovery(tx, payoutId);

    const row = await tx.expertPayout.findUnique?.({
      where: { id: payoutId },
      select: {
        amountPaise: true,
        method: true,
        expertProfileId: true,
      },
    });
    if (row) {
      stagedNotice = await stageExpertPayoutNotice(tx, {
        expertProfileId: row.expertProfileId,
        payoutId,
        status: "FAILED",
        amountPaise: Number(row.amountPaise),
        currency: SETTLEMENT_CURRENCY,
        method: row.method,
        reason: errorMessage.slice(0, 500),
        message: payoutFailureMessage("OTHER", Number(row.amountPaise)),
      });
    }
  });

  await flushExpertPayoutNotice(stagedNotice);

  return {
    payoutId,
    success: false,
    error: errorMessage,
  };
}

/** What the staging transaction at the send boundary decided. */
type ExpertStageOutcome =
  | { kind: "staged"; account: PayoutDestination; netPaise: number }
  /** Money became owed after the claim: nothing staged, nothing sent, the row left claimed. */
  | { kind: "held"; reason: string }
  /** The earnings no longer cover the payout: failed with its earnings returned. */
  | {
      kind: "short";
      reason: string;
      notice: StagedExpertPayoutNotice | null;
    }
  | { kind: "refused" }
  | { kind: "moved" };

/** A refusal decided before the gateway request, which fails the unsent payout; any other error there releases it. */
class UnsentPayoutRefusal extends Error {}

async function processSinglePayout(
  payout: {
    id: string;
    expertProfileId: string;
    provider: PaymentGateway;
    amountPaise: number;
    method: PayoutMethod;
    idempotencyKey: string | null;
    retryCount?: number;
    dailyCapBypassedAt?: Date | null;
    payoutAccount: PayoutDestination | null;
    expertProfile: {
      payoutAccounts?: PayoutDestination[];
      user: {
        name: string | null;
        email: string | null;
        [key: string]: unknown;
      };
      [key: string]: unknown;
    };
    [key: string]: unknown;
  },
  failures: RunFailureReporter,
  signal?: AbortSignal,
): Promise<PayoutResult> {
  // Nothing marks a row a run stops short of sending: the stuck-payout job finds it as it was.
  const leaseLost = () =>
    signal?.aborted
      ? { payoutId: payout.id, success: false, skipped: true }
      : null;
  let providerPayoutId: string | undefined;
  let submittedToGateway = false;
  let claimedAt: Date | null = null;
  let sendStartedAt: Date | null = null;
  const markSubmitted = () => {
    submittedToGateway = true;
  };
  const release = () => releaseUnsentClaim(payout.id, claimedAt, sendStartedAt);
  // A release the database refuses leaves the claim to the stuck-payout job, and the run goes on.
  const releaseOrLeaveClaimed = () =>
    release().catch((err: unknown) =>
      failures.add("payout.release-failed", err, { payoutId: payout.id }),
    );
  try {
    // A row that was claimed before is asked about once more, ahead of any path that could fail and release it.
    if ((payout.retryCount ?? 0) > 0) {
      const stopped = leaseLost();
      if (stopped) return stopped;
      const held = await holdRetriedPayoutTheGatewayHolds(payout.id);
      if (held) return held;
    }
    const claim = await claimExpertPayoutForDisbursement(
      {
        id: payout.id,
        expertProfileId: payout.expertProfileId,
        amountPaise: payout.amountPaise,
        dailyCapBypassed: Boolean(payout.dailyCapBypassedAt),
      },
      failures,
    );
    if ("blocked" in claim) return claim.blocked;
    claimedAt = claim.admittedAt;
    // The deduction date is the claim's admission instant, just before this first submission; the planning year and
    // the daily caps' IST day are read from it.
    const tdsDeductedAt = claim.admittedAt;
    const financialYear = getIndianFinancialYear(tdsDeductedAt);

    const expertTaxInfo = await prisma.expertTaxInfo.findUnique({
      where: { expertProfileId: payout.expertProfileId },
    });
    if (expertTaxInfo && !expertTaxInfo.isIndianResident) {
      throw new UnsentPayoutRefusal(
        "Payouts to non-resident experts are not supported yet (Section 195 TDS not implemented). " +
          `Expert: ${payout.expertProfileId}. Please process this payout manually.`,
      );
    }

    const cumulativeBeforePayout = await getCurrentFYCumulativePayments(
      payout.expertProfileId,
      financialYear,
    );
    const tdsInput: ExpertTdsInput = {
      expertProfileId: payout.expertProfileId,
      payoutId: payout.id,
      netSharePaise: payout.amountPaise,
      grossThisPayoutPaise: await earningsGrossPaise(
        prisma,
        { payoutId: payout.id },
        payout.amountPaise,
      ),
      capacityPaise: payout.amountPaise,
      financialYear,
      cumulativeBeforePayout,
      taxInfo: expertTaxInfo,
      resolvedRate: await resolveEffectiveTdsRate(
        prisma,
        "194O",
        tdsDeductedAt,
      ),
      allowCatchUp: true,
    };
    let plan = await planExpertPayoutTds(prisma, tdsInput);

    // Stage TDS fields before gateway submission so an immediate completion webhook posts the net cash leg.
    // The send boundary, in one transaction with the staging write: the money gate is read again
    // (holds before the shortfall), then the account as it is now, and that account is the one sent to.
    const stage = (p: ExpertTdsPlan) =>
      prisma.$transaction(
        async (tx): Promise<ExpertStageOutcome> => {
          const verdict = await decidePayoutSend({
            livePayoutsEnabled: ENABLE_LIVE_PAYOUTS,
            platformHeld: () => expertSendHeld(tx, payout.expertProfileId),
            destination: async () => ({ kind: "ok" }),
            ...expertMoneyChecks(tx, payout.id, payout.amountPaise),
          });
          if (verdict.kind === "hold") {
            return { kind: "held", reason: verdict.reason };
          }
          if (verdict.kind === "fail") {
            const failed = await failUnsentExpertPayoutTx(
              tx,
              payout.id,
              { ...PROCESSING_UNSENT, ...NOT_PARKED },
              verdict.reason,
            );
            return failed
              ? { kind: "short", reason: verdict.reason, notice: failed.notice }
              : { kind: "moved" };
          }
          const current = await tx.expertPayout.findUnique({
            where: { id: payout.id },
            include: APPROVED_PAYOUT_INCLUDE,
          });
          const account = current ? payableDestination(current) : null;
          // Details submitted again since mint make an approved payout wait too: its earnings return to the next batch.
          if (!account || payoutAccountHold(account) !== null) {
            return { kind: "refused" };
          }
          await lockMemberOveragesForSend(tx, {
            earnings: { some: { payoutId: payout.id } },
          });
          await lockEarningsForSend(tx, "expert", payout.id);
          const recoveredPaise = await clawbackRecoveredPaise(tx, payout.id);
          const cashPaise =
            payout.amountPaise - p.withholdPaise + p.creditPaise;
          // Tax is withheld in full, then the expert keeps ₹250, then the debt takes what is left.
          const keptPaise = recoveryAfterTaxPaise(recoveredPaise, cashPaise);
          const written = await tx.expertPayout.updateMany({
            where: { id: payout.id, status: PayoutStatus.PROCESSING },
            data: {
              tdsDeductedAt,
              tdsAmountPaise: p.withholdPaise,
              netAmountPaise: cashPaise - keptPaise,
              tdsRateAppliedBps: p.rateAppliedBps,
              tdsFinancialYear: financialYear,
              tdsCatchUpFy: p.catchUpFy,
              tdsCarryPaise: p.carryPaise,
              tdsCreditPaise: p.creditPaise,
            },
          });
          if (written.count === 0) return { kind: "moved" };
          if (keptPaise < recoveredPaise) {
            await releaseClawbackRecoveryAbove(tx, payout.id, keptPaise);
          }
          await stampFirstSend(tx.expertPayout, payout.id, account);
          return { kind: "staged", account, netPaise: cashPaise - keptPaise };
        },
        { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
      );
    let staged: ExpertStageOutcome;
    try {
      try {
        staged = await withSerializableRetry(() => stage(plan));
      } catch (err) {
        // The database allows one catch-up per expert per FY; the loser pays on its own gross.
        if (!plan.catchUpFy || !isTdsCatchUpRace(err)) throw err;
        plan = await planExpertPayoutTds(prisma, {
          ...tdsInput,
          allowCatchUp: false,
        });
        staged = await withSerializableRetry(() => stage(plan));
      }
    } catch (err) {
      // A conflict that outlasts the retries staged and sent nothing: the payout stays claimed for the stuck-payout job.
      if (!isTransientTransactionAbort(err)) throw err;
      staged = {
        kind: "held",
        reason: "the staging transaction kept conflicting",
      };
    }
    if (staged.kind === "held") {
      console.warn(`[Payouts] Payout ${payout.id} held — ${staged.reason}`);
      // Nothing was staged or sent: the payout waits APPROVED and keeps no place under the day's caps.
      await release();
      failures.add(
        "payout.held-at-send",
        new Error(
          "Payout held at the send boundary: money became owed after its claim",
        ),
        { payoutId: payout.id, reason: staged.reason },
        { expected: true },
      );
      return { payoutId: payout.id, success: false, skipped: true };
    }
    if (staged.kind === "short") {
      await flushExpertPayoutNotice(staged.notice);
      reportFailedUnsent(failures, staged.reason, {
        payoutId: payout.id,
        reason: staged.reason,
      });
      return { payoutId: payout.id, success: false, error: staged.reason };
    }
    if (staged.kind === "refused") {
      throw new UnsentPayoutRefusal(
        "The payout's account is missing, unverified, frozen or cooling off",
      );
    }

    if (
      plan.withholdPaise > 0 ||
      plan.creditPaise > 0 ||
      plan.carryPaise !== 0
    ) {
      console.log(
        JSON.stringify({
          event: "tds_deduction",
          payoutId: payout.id,
          expertProfileId: payout.expertProfileId,
          grossAmount: tdsInput.grossThisPayoutPaise,
          taxableAmount: plan.taxablePaise,
          cumulativeBeforePayout,
          tdsAmount: plan.withholdPaise,
          tdsCreditPaise: plan.creditPaise,
          tdsCarryPaise: plan.carryPaise,
          tdsCatchUpFy: plan.catchUpFy,
          tdsRateAppliedBps: plan.rateAppliedBps,
          tdsSection: plan.tdsSection,
          netAmountPaise: staged.kind === "staged" ? staged.netPaise : null,
          financialYear,
          reason: plan.reason,
          timestamp: new Date().toISOString(),
        }),
      );
    }

    if (staged.kind === "moved") {
      console.warn(
        `[Payouts] Payout ${payout.id} left PROCESSING before submission — skipping`,
      );
      failures.add(
        "payout.moved-before-submission",
        new Error("Claimed payout moved before gateway submission"),
        { payoutId: payout.id },
        { level: "warning" },
      );
      return { payoutId: payout.id, success: false, skipped: true };
    }

    const payoutAmountAfterTDS = staged.netPaise;
    if (payoutAmountAfterTDS === 0) {
      await completeZeroCashExpertPayout(payout.id);
      return { payoutId: payout.id, success: true };
    }

    const payoutForGateway = { ...payout, amountPaise: payoutAmountAfterTDS };
    const stopped = leaseLost();
    if (stopped) {
      await release();
      return stopped;
    }
    // The last step before the gateway: a stop or a pause committed since the staging holds the payout here.
    const start = await sendStartOrConflict(() =>
      markExpertSendStarting(
        prisma,
        payout,
        { ...PROCESSING_UNSENT, ...NOT_PARKED },
        (tx) => stagedDestinationPayable(tx, payout.id, false),
      ),
    );
    if (start.kind === "refused") {
      if (start.why !== "MOVED") await release();
      return sendNotStarted(payout.id, start.why, failures);
    }
    sendStartedAt = start.at;

    let gatewayStatus: string;
    if (payout.provider === PaymentGateway.RAZORPAY) {
      ({ id: providerPayoutId, status: gatewayStatus } =
        await processRazorpayPayout(
          payoutForGateway,
          staged.account,
          markSubmitted,
          lastBrakeCheck(prisma, payout.expertProfileId),
          undefined,
          signal,
        ));
    } else {
      throw new UnsentPayoutRefusal(`Unsupported provider: ${payout.provider}`);
    }

    await prisma.expertPayout.updateMany({
      where: { id: payout.id, providerPayoutId: null },
      data: { providerPayoutId },
    });
    await recordSubmittedStatus(payout.id, gatewayStatus, failures);

    return {
      payoutId: payout.id,
      success: true,
      providerPayoutId,
    };
  } catch (error) {
    // Stopped, paused or unreadable just before the request: nothing was sent, so the claim is released.
    if (error instanceof SendRefusedBeforeRequest) {
      await releaseOrLeaveClaimed();
      return sendNotStarted(payout.id, error.why, failures);
    }
    // The transport refused to start the request: nothing was sent, so the claim is released.
    if (signal?.aborted && error === signal.reason) {
      await releaseOrLeaveClaimed();
      return { payoutId: payout.id, success: false, skipped: true };
    }
    // An error that is not a refusal (a dropped connection, a timeout) before the request: nothing was sent, so the
    // payout keeps its approval and earnings, the expert is told nothing, and the next run sends it.
    if (!submittedToGateway && !(error instanceof UnsentPayoutRefusal)) {
      await releaseOrLeaveClaimed();
      console.error(
        `[Payouts] Payout ${payout.id} could not be prepared; nothing was sent`,
        error,
      );
      failures.add("payout.not-prepared", error, { payoutId: payout.id });
      return { payoutId: payout.id, success: false, skipped: true };
    }
    return handleProcessSinglePayoutError(
      payout.id,
      error,
      providerPayoutId,
      submittedToGateway,
      failures,
    );
  }
}

/** A first send whose gateway request did not start; its claim is released first, so the next run sends it once the cause clears. */
function sendNotStarted(
  payoutId: string,
  why: SendStartRefusal,
  failures: RunFailureReporter,
): PayoutResult {
  const reason = SEND_START_REASONS[why];
  console.warn(`[Payouts] Payout ${payoutId} not sent — ${reason}`);
  failures.add(
    why === "MOVED" ? "payout.moved-before-submission" : "payout.held-at-send",
    new Error("Payout not sent: its gateway request did not start"),
    { payoutId, reason },
    why === "MOVED" ? { level: "warning" } : { expected: true },
  );
  return { payoutId, success: false, skipped: true };
}

/** An account can receive a transfer now: the account gates of payoutEligibilityReason, every other gate held open. */
function accountGatesPass(account: PayoutDestination): boolean {
  return (
    payoutEligibilityReason({
      livePayoutsEnabled: true,
      isIndianResident: true,
      defaultAccount: account,
      readyAmount: PAYOUT_CONSTANTS.MINIMUM_PAYOUT_AMOUNT,
      minimumAmount: PAYOUT_CONSTANTS.MINIMUM_PAYOUT_AMOUNT,
    }) === null
  );
}

/**
 * The staged destination can still be paid, read again under the account rows' share lock: the account the
 * send goes to passes the account gates and is the fund account the first send recorded; a retry's account
 * has also not been written since that first send.
 */
async function stagedDestinationPayable(
  tx: Tx,
  payoutId: string,
  retry: boolean,
): Promise<boolean> {
  const current = await tx.expertPayout.findUnique({
    where: { id: payoutId },
    include: APPROVED_PAYOUT_INCLUDE,
  });
  if (!current) return false;
  const account = payableDestination(current);
  if (!account || !accountGatesPass(account)) return false;
  if (
    current.sentFundAccountId !== null &&
    account.razorpayFundAccId !== current.sentFundAccountId
  ) {
    return false;
  }
  return !retry || stagedRetryDestination(current).kind === "ok";
}

/**
 * A claimed payout whose first gateway request never started goes back to APPROVED with nothing staged and no
 * admission under the day's caps, by one conditional update on that unsent state; the next run claims it again.
 * It matches only the claim made at `claimedAt`, so a run never releases another run's claim.
 */
async function releaseUnsentClaim(
  payoutId: string,
  claimedAt: Date | null,
  sendStartedAt: Date | null,
): Promise<void> {
  if (!claimedAt) return;
  await prisma.expertPayout.updateMany({
    where: {
      id: payoutId,
      ...PROCESSING_UNSENT,
      ...NOT_PARKED,
      dailyCapAdmittedAt: claimedAt,
      sendStartedAt,
    },
    data: {
      status: PayoutStatus.APPROVED,
      dailyCapAdmittedAt: null,
      sendStartedAt: null,
      tdsDeductedAt: null,
      debitAccountHash: null,
      sentFundAccountId: null,
      ...NOTHING_WITHHELD,
    },
  });
}

/**
 * A payout claimed before may have reached the gateway. Found there, it is
 * bound and handed to reconciliation unsent; any answer but "none" leaves it
 * where it is. Null when the gateway confirms it holds nothing.
 */
async function holdRetriedPayoutTheGatewayHolds(
  payoutId: string,
): Promise<PayoutResult | null> {
  // Only a payout with nothing staged is ever APPROVED, so nothing was sent under any debit account.
  const ref = await findRazorpayPayoutByReference(
    { id: payoutId, debitAccountHash: null },
    { neverSent: true },
  );
  if (ref.kind === "none") return null;
  if (ref.kind === "found") {
    await prisma.expertPayout.updateMany({
      where: {
        id: payoutId,
        status: PayoutStatus.APPROVED,
        providerPayoutId: null,
      },
      // Found sent with nothing staged, it counts toward the day it is found on.
      data: {
        status: PayoutStatus.PROCESSING,
        providerPayoutId: ref.providerPayoutId,
        dailyCapAdmittedAt: new Date(),
      },
    });
    return {
      payoutId,
      success: false,
      skipped: true,
      providerPayoutId: ref.providerPayoutId,
    };
  }
  return {
    payoutId,
    success: false,
    skipped: true,
    error: `reference lookup ${ref.kind}: ${ref.detail}`,
  };
}

/** Records the debit account and the fund account of a payout's first send, once: a retry never overwrites them. */
async function stampFirstSend(
  payouts: Pick<Tx["expertPayout"], "updateMany">,
  payoutId: string,
  account: PayoutDestination,
): Promise<void> {
  await payouts.updateMany({
    where: { id: payoutId, debitAccountHash: null, sentFundAccountId: null },
    data: {
      debitAccountHash: debitAccountFingerprint() ?? undefined,
      sentFundAccountId: account.razorpayFundAccId,
    },
  });
}

/** A payout the gateway holds nothing for: still PROCESSING, no gateway payout bound. */
const PROCESSING_UNSENT = {
  status: PayoutStatus.PROCESSING,
  providerPayoutId: null,
} satisfies Prisma.ExpertPayoutWhereInput;

/**
 * Fails a payout nothing was sent for, returns its earnings to READY and
 * stages the payee's notice, in the caller's transaction. Null on a lost CAS.
 */
async function failUnsentExpertPayoutTx(
  tx: Tx,
  payoutId: string,
  from: Prisma.ExpertPayoutWhereInput,
  reason: string,
): Promise<{ notice: StagedExpertPayoutNotice | null } | null> {
  const failed = await tx.expertPayout.updateMany({
    where: { id: payoutId, ...from },
    data: {
      status: PayoutStatus.FAILED,
      failureReason: reason.slice(0, 500),
      needsReconciliationAt: null,
      ...failureFields(LOCAL_FAILURE),
    },
  });
  if (failed.count === 0) return null;
  await returnExpertShares(tx, payoutId);
  await releaseClawbackRecovery(tx, payoutId);
  const row = await tx.expertPayout.findUnique({
    where: { id: payoutId },
    select: {
      amountPaise: true,
      method: true,
      expertProfileId: true,
    },
  });
  if (!row) return { notice: null };
  return {
    notice: await stageExpertPayoutNotice(tx, {
      expertProfileId: row.expertProfileId,
      payoutId,
      status: "FAILED",
      amountPaise: Number(row.amountPaise),
      currency: SETTLEMENT_CURRENCY,
      method: row.method,
      reason: reason.slice(0, 500),
      ...(failedForPracticeMoney(reason)
        ? { message: PRACTICE_PAYOUT_WORDS }
        : {}),
    }),
  };
}

/** One payout that failed before its send: a shortfall is a fault, practice money is expected around the go-live moment. */
function reportFailedUnsent(
  failures: RunFailureReporter,
  reason: string,
  context: Record<string, unknown>,
): void {
  if (failedForPracticeMoney(reason)) {
    failures.add(
      "payout.before-go-live",
      new Error("Payout failed before its send: it holds practice money"),
      context,
      { expected: true },
    );
    return;
  }
  failures.add(
    "payout.shortfall-before-send",
    new Error("Payout failed before its send: its earnings no longer cover it"),
    context,
    { level: "error" },
  );
}

/**
 * Fails a payout the gateway confirms it never received: its earnings return
 * to READY and the expert is told why. False when another writer moved the row.
 */
export async function failExpertPayoutNeverSent(
  payoutId: string,
  reason: string,
): Promise<boolean> {
  // Never staged means never sent; a staged or a parked payout is failed only through the operator door.
  const failed = await prisma.$transaction((tx) =>
    failUnsentExpertPayoutTx(
      tx,
      payoutId,
      { ...PROCESSING_UNSENT, netAmountPaise: null, ...NOT_PARKED },
      reason,
    ),
  );
  if (!failed) return false;
  await flushExpertPayoutNotice(failed.notice);
  return true;
}

/**
 * An operator resolves a payout parked for a person, by compare-and-set on the
 * parked row. NOT_PAID fails it, returns its earnings to READY and tells the
 * expert. PAID binds a gateway payout the gateway knows and that is this
 * payout (`assertGatewayPayoutIsOurs`), after which the status jobs and
 * webhooks settle it like any payout the gateway holds. Either outcome clears
 * the mark. A parked payout that carries a gateway id is resolved only while
 * the gateway still does not know that id.
 */
export async function resolveParkedExpertPayout(
  payoutId: string,
  resolution: ParkedPayoutResolution,
): Promise<{ status: PayoutStatus; amountPaise: number }> {
  const row = await prisma.expertPayout.findUnique({
    where: { id: payoutId },
    select: {
      status: true,
      failureReason: true,
      providerPayoutId: true,
      amountPaise: true,
      netAmountPaise: true,
      needsReconciliationAt: true,
      sentFundAccountId: true,
      debitAccountHash: true,
    },
  });
  if (row?.status !== PayoutStatus.PROCESSING || !row.needsReconciliationAt) {
    throw new PayoutNotParkedError();
  }
  // RazorpayX is asked about this payout only under the debit account its first send recorded.
  assertPayoutReadable(row);
  // A parked payout that carries a gateway id is parked because the gateway did not know that id.
  if (
    row.providerPayoutId &&
    (await readGatewayPayoutFacts(row.providerPayoutId, row)).known
  ) {
    throw new ParkedPayoutGatewayCheckError(
      "GATEWAY_KNOWS_PAYOUT",
      "RazorpayX knows the payout id on this payout, so it settles by its status and not by hand.",
    );
  }
  // The compare-and-set takes only a marked row, with the gateway id it was read with, absent or not; either outcome clears the mark.
  const parkedUnsent = {
    status: PayoutStatus.PROCESSING,
    providerPayoutId: row.providerPayoutId,
    needsReconciliationAt: { not: null },
  } satisfies Prisma.ExpertPayoutWhereInput;
  const amountPaise = Number(row.amountPaise);

  if (resolution.outcome === "NOT_PAID") {
    await assertNoGatewayPayoutUnderReference({ ...row, id: payoutId });
    const reason =
      `Operator confirmed not paid: ${resolution.reason} | ${row.failureReason}`.slice(
        0,
        500,
      );
    const failed = await prisma.$transaction(
      (tx) => failUnsentExpertPayoutTx(tx, payoutId, parkedUnsent, reason),
      { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
    );
    if (!failed) throw new PayoutNotParkedError();
    await flushExpertPayoutNotice(failed.notice);
    return { status: PayoutStatus.FAILED, amountPaise };
  }

  assertGatewayPayoutIsOurs(
    await readGatewayPayoutFacts(resolution.gatewayPayoutId, row),
    {
      payoutId,
      stagedAmountPaise: row.netAmountPaise,
      currency: SETTLEMENT_CURRENCY,
      firstSendFundAccountId: row.sentFundAccountId,
    },
  );
  const { gatewayPayoutId } = resolution;
  try {
    const bound = await withSerializableRetry(() =>
      prisma.$transaction(
        async (tx) => {
          // One gateway payout settles one payout, on either rail; the unique index covers this rail.
          const onOtherRail = await tx.organizationPayout.findFirst({
            where: { gatewayPayoutId },
            select: { id: true },
          });
          if (onOtherRail) throw new GatewayPayoutAlreadyBoundError();
          return tx.expertPayout.updateMany({
            where: { id: payoutId, ...parkedUnsent },
            data: {
              providerPayoutId: gatewayPayoutId,
              needsReconciliationAt: null,
              failureReason:
                `Operator bound gateway payout ${gatewayPayoutId}: ${resolution.reason}`.slice(
                  0,
                  500,
                ),
            },
          });
        },
        { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
      ),
    );
    if (bound.count === 0) throw new PayoutNotParkedError();
  } catch (err) {
    if (isUniqueViolation(err)) throw new GatewayPayoutAlreadyBoundError();
    throw err;
  }
  return { status: PayoutStatus.PROCESSING, amountPaise };
}

/** The money checks of the send gate over one payout's batched earnings. */
function expertMoneyChecks(
  db: PrismaLike,
  payoutId: string,
  amount: number,
): Pick<
  PayoutSendChecks,
  | "practiceMoney"
  | "activeDispute"
  | "refundInFlightOrOwed"
  | "memberOverageUnpaid"
  | "shortfall"
> {
  const gated = async (payment: Prisma.PaymentWhereInput) =>
    (await db.expertEarnings.findFirst({
      where: { payoutId, payment },
      select: { id: true },
    })) !== null;
  return {
    practiceMoney: async () => {
      const practice = practicePaymentWhere();
      return practice !== null && gated(practice);
    },
    activeDispute: () => gated(DISPUTE_GATED_PAYMENT_WHERE),
    refundInFlightOrOwed: async () =>
      (await gated(REFUND_GATED_PAYMENT_WHERE)) ||
      awaitsPersonsAnswer(db, "expert", payoutId),
    memberOverageUnpaid: () => gated(MEMBER_OVERAGE_GATED_PAYMENT_WHERE),
    shortfall: async () => {
      const owedAgg = await db.expertEarnings.aggregate({
        where: { payoutId },
        _sum: { expertSharePaise: true, refundedSharePaise: true },
      });
      const owedPaise =
        sumPaise(owedAgg._sum.expertSharePaise) -
        sumPaise(owedAgg._sum.refundedSharePaise);
      return owedPaise < amount ? { owedPaise, expectedPaise: amount } : null;
    },
  };
}

/**
 * The destination of a staged retry. The staged body took its fund account and
 * mode from the account row, so a row written since the first submission
 * (`updatedAt` after `tdsDeductedAt`), one whose last write is unknown, or one
 * naming another fund account than the first send recorded may no longer give
 * the same body.
 */
function stagedRetryDestination(payout: {
  tdsDeductedAt: Date | null;
  sentFundAccountId: string | null;
  payoutAccount: PayoutDestination | null;
  expertProfile: { payoutAccounts?: PayoutDestination[] };
}): PayoutDestinationCheck {
  const account = payableDestination(payout);
  if (!account?.razorpayFundAccId) {
    return {
      kind: "refused",
      reason:
        "The payout's account is missing, unverified, frozen or cooling off",
    };
  }
  if (
    !payout.tdsDeductedAt ||
    !account.updatedAt ||
    account.updatedAt > payout.tdsDeductedAt ||
    (payout.sentFundAccountId !== null &&
      account.razorpayFundAccId !== payout.sentFundAccountId)
  ) {
    return {
      kind: "changed",
      reason:
        "PAYOUT_ACCOUNT_CHANGED_SINCE_FIRST_SEND: the payout account was written after this payout was first submitted",
    };
  }
  return { kind: "ok" };
}

/**
 * Parks a staged payout that may have been sent: it stays PROCESSING with its
 * earnings linked and waits for a person. The pass that parks it marks the row,
 * records one finding and stages one notice to the expert; a later pass changes
 * nothing.
 */
async function parkExpertPayoutTx(
  tx: Tx,
  row: {
    id: string;
    expertProfileId: string;
    amountPaise: number;
    retryCount: number;
    failureReason: string | null;
    needsReconciliationAt: Date | null;
  },
  cause: PayoutParkCause,
  detail: string,
  from: Prisma.ExpertPayoutWhereInput = PROCESSING_UNSENT,
): Promise<{
  kind: "parked" | "moved";
  cause?: PayoutParkCause;
  first: boolean;
  bell: StagedTrigger | null;
}> {
  if (row.needsReconciliationAt) {
    return { kind: "parked", first: false, bell: null };
  }
  // The mark is set by compare-and-set, so one pass parks the payout and tells the expert.
  const marked = await tx.expertPayout.updateMany({
    where: {
      id: row.id,
      ...from,
      ...NOT_PARKED,
      retryCount: row.retryCount,
    },
    data: {
      needsReconciliationAt: new Date(),
      failureReason: parkedPayoutReason(cause, detail, row.failureReason),
    },
  });
  if (marked.count === 0) return { kind: "moved", first: false, bell: null };
  await recordSystemEventSafe({
    db: tx,
    category: "PAYOUT",
    severity: "ERROR",
    message: `PAYOUT_NEEDS_RECONCILIATION: expert payout ${row.id} may have been sent and waits for an operator to resolve it (${cause})`,
    context: {
      payoutId: row.id,
      expertProfileId: row.expertProfileId,
      cause,
      detail,
      retryCount: row.retryCount,
    },
  });
  const profile = await tx.expertProfile.findUnique({
    where: { id: row.expertProfileId },
    select: { userId: true },
  });
  const triggered = profile
    ? await notifyPayoutFailed(
        profile.userId,
        {
          amount: Number(row.amountPaise),
          currency: SETTLEMENT_CURRENCY,
          payoutId: row.id,
          delayed: true,
          dashboardUrl: `${getAppUrl()}${goHref("expert", "earnings")}`,
        },
        { tx, entityRef: `consultantPayout:${row.id}:DELAYED` },
      )
    : null;
  return {
    kind: "parked",
    cause,
    first: true,
    bell: triggered?.staged ?? null,
  };
}

/**
 * Parks a PROCESSING payout for an operator on evidence a job holds: the
 * gateway does not know the id the row carries, or the debit account the
 * payout was first sent from is not the one configured now or was never recorded.
 * Marked once; "moved" when the row is no longer in the state the cause speaks of.
 */
export async function parkExpertPayoutForOperator(
  payoutId: string,
  cause:
    "UNKNOWN_GATEWAY_ID" | "DEBIT_ACCOUNT_CHANGED" | "DEBIT_ACCOUNT_UNVERIFIED",
  detail: string,
): Promise<"parked" | "already" | "moved"> {
  const out = await withSerializableRetry(() =>
    prisma.$transaction(
      async (tx) => {
        const row = await tx.expertPayout.findUnique({
          where: { id: payoutId },
          select: {
            id: true,
            status: true,
            providerPayoutId: true,
            expertProfileId: true,
            amountPaise: true,
            retryCount: true,
            failureReason: true,
            needsReconciliationAt: true,
          },
        });
        // An unknown gateway id needs one to be unknown; a debit-account doubt parks with or without one.
        if (
          row?.status !== PayoutStatus.PROCESSING ||
          (cause === "UNKNOWN_GATEWAY_ID" && !row.providerPayoutId)
        ) {
          return { kind: "moved" as const, first: false, bell: null };
        }
        return parkExpertPayoutTx(tx, row, cause, detail, {
          status: PayoutStatus.PROCESSING,
          providerPayoutId: row.providerPayoutId,
        });
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
    ),
  );
  if (out.bell) {
    await attemptTrigger(out.bell).catch((err: unknown) =>
      reportSentryError(err, { subsystem: "payments", level: "warning" }),
    );
  }
  if (out.kind === "moved") return "moved";
  return out.first ? "parked" : "already";
}

/**
 * Sends a staged payout again, in place: the caller holds the gateway's fresh
 * "no payout under this reference". The row stays PROCESSING throughout; the
 * send gate runs in the transaction that records the attempt by a
 * compare-and-set on `retryCount`; the body is the staged amount under the
 * first send's key. No error from the re-send fails the row, and nothing here
 * fails or releases it: past the ceiling or the gateway's key window, or when
 * it can no longer be paid as staged, it is parked for a person.
 */
export async function retryStagedExpertPayout(
  payoutId: string,
  failures: RunFailureReporter,
  opts: { deadlineAt?: number; signal?: AbortSignal } = {},
): Promise<StagedPayoutRetry> {
  const decision = await withSerializableRetry(() =>
    prisma.$transaction(
      async (tx) => {
        const row = await tx.expertPayout.findUnique({
          where: { id: payoutId },
          include: APPROVED_PAYOUT_INCLUDE,
        });
        if (
          row?.status !== PayoutStatus.PROCESSING ||
          row.providerPayoutId ||
          row.netAmountPaise === null ||
          row.provider !== PaymentGateway.RAZORPAY
        ) {
          return { kind: "moved" as const };
        }
        const park = (cause: PayoutParkCause, detail: string) =>
          parkExpertPayoutTx(tx, row, cause, detail);
        // Once parked, only a person moves it: no later pass reads the gate again.
        if (row.needsReconciliationAt) {
          return { kind: "parked" as const, first: false, bell: null };
        }
        // A retry runs only under the debit account its first send recorded.
        const doubt = debitAccountDoubt(
          row.debitAccountHash,
          debitAccountFingerprint(),
        );
        if (doubt) return park(doubt.cause, doubt.detail);
        const parkCause = stagedRetryParkCause(row);
        if (parkCause) return park(parkCause.cause, parkCause.detail);
        const verdict = await decidePayoutSend({
          livePayoutsEnabled: ENABLE_LIVE_PAYOUTS,
          platformHeld: () => expertSendHeld(tx, row.expertProfileId),
          destination: async () => stagedRetryDestination(row),
          ...expertMoneyChecks(tx, payoutId, row.amountPaise),
        });
        if (verdict.kind === "hold") {
          if (verdict.hold === "DESTINATION_CHANGED") {
            return park("DESTINATION_CHANGED", verdict.reason);
          }
          return {
            kind: "held" as const,
            reason: verdict.reason,
            hold: verdict.hold,
          };
        }
        // A "none" may justify sending the same body again; it never releases the earnings of a payout that may have been sent.
        if (verdict.kind === "fail") {
          return park(verdict.cause, verdict.reason);
        }
        await lockMemberOveragesForSend(tx, {
          earnings: { some: { payoutId } },
        });
        await lockEarningsForSend(tx, "expert", payoutId);
        const attempt = await tx.expertPayout.updateMany({
          where: {
            id: payoutId,
            ...PROCESSING_UNSENT,
            ...NOT_PARKED,
            retryCount: row.retryCount,
          },
          data: { retryCount: { increment: 1 } },
        });
        if (attempt.count === 0) {
          return { kind: "moved" as const };
        }
        return { kind: "send" as const, row, netAmount: row.netAmountPaise };
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
    ),
  );
  if (decision.kind === "parked" || decision.kind === "moved") {
    if ("bell" in decision && decision.bell) {
      await attemptTrigger(decision.bell).catch((err: unknown) =>
        failures.add("payout.delayed-notice-failed", err, { payoutId }),
      );
    }
    return decision.kind === "moved"
      ? { kind: "moved" }
      : { kind: "parked", cause: decision.cause, first: decision.first };
  }
  if (decision.kind !== "send") return decision;

  const { row, netAmount } = decision;
  if (netAmount === 0) {
    await completeZeroCashExpertPayout(payoutId);
    return { kind: "completed" };
  }
  const thisAttempt = {
    id: payoutId,
    ...PROCESSING_UNSENT,
    ...NOT_PARKED,
    retryCount: row.retryCount + 1,
  } satisfies Prisma.ExpertPayoutWhereInput;
  // An attempt that never started is handed back, so the payout stays retryable; an earlier send stays recorded.
  const handBack = () =>
    prisma.expertPayout.updateMany({
      where: thisAttempt,
      data: { retryCount: row.retryCount, sendStartedAt: row.sendStartedAt },
    });
  const start = await sendStartOrConflict(() =>
    markExpertSendStarting(prisma, row, thisAttempt, (tx) =>
      stagedDestinationPayable(tx, payoutId, true),
    ),
  );
  if (start.kind === "refused") {
    await handBack();
    return start.why === "MOVED"
      ? { kind: "moved" }
      : {
          kind: "held",
          reason: SEND_START_REASONS[start.why],
          hold:
            start.why === "DESTINATION"
              ? "DESTINATION_CHANGED"
              : "PLATFORM_HOLD",
        };
  }
  let providerPayoutId: string | undefined;
  try {
    const account = payableDestination(row);
    if (!account) throw new Error("The payout's account is no longer payable");
    const sent = await processRazorpayPayout(
      { ...row, amountPaise: netAmount },
      account,
      () => {},
      lastBrakeCheck(prisma, row.expertProfileId),
      opts.deadlineAt,
      opts.signal,
    );
    providerPayoutId = sent.id;
    await prisma.expertPayout.updateMany({
      where: { id: payoutId, providerPayoutId: null },
      data: { providerPayoutId },
    });
    await recordSubmittedStatus(payoutId, sent.status, failures);
    return { kind: "sent", providerPayoutId };
  } catch (error) {
    // Stopped, paused or unreadable just before the request: nothing was sent, so the attempt is handed back.
    if (error instanceof SendRefusedBeforeRequest) {
      await handBack();
      return { kind: "held", reason: error.message, hold: "PLATFORM_HOLD" };
    }
    if (providerPayoutId) {
      await handleProcessSinglePayoutError(
        payoutId,
        error,
        providerPayoutId,
        true,
        failures,
      );
      return { kind: "sent", providerPayoutId };
    }
    // The transport refused to start the request after the lease was lost: nothing was sent, so the attempt is handed back.
    if (opts.signal?.aborted && error === opts.signal.reason) {
      await handBack();
      return { kind: "moved" };
    }
    const message = error instanceof Error ? error.message : String(error);
    await prisma.expertPayout.updateMany({
      where: { id: payoutId, ...PROCESSING_UNSENT },
      data: {
        failureReason:
          `Retry outcome unknown; awaiting reconcile by reference id: ${message}`.slice(
            0,
            500,
          ),
      },
    });
    return { kind: "held", reason: `retry outcome unknown: ${message}` };
  }
}

async function processRazorpayPayout(
  payout: {
    id: string;
    amountPaise: number;
    method: PayoutMethod;
    idempotencyKey: string | null;
  },
  account: {
    razorpayFundAccId: string | null;
    accountType: string;
  },
  onSubmit: () => void,
  beforeSend: () => Promise<void>,
  deadlineAt?: number,
  signal?: AbortSignal,
): Promise<{ id: string; status: string }> {
  if (!isRazorpayPayoutsConfigured()) {
    throw new UnsentPayoutRefusal("RazorpayX Payouts not configured");
  }

  if (SETTLEMENT_CURRENCY !== "INR") {
    throw new UnsentPayoutRefusal(
      `Razorpay payouts only support INR. Got: ${SETTLEMENT_CURRENCY}. ` +
        `International payouts require manual processing for MVP.`,
    );
  }

  if (!account.razorpayFundAccId) {
    throw new UnsentPayoutRefusal("Razorpay fund account not found");
  }

  const razorpayPayouts = getRazorpayPayoutsService();
  const mode = razorpayPayouts.determinePayoutMode(
    payout.amountPaise,
    account.accountType === "UPI" ? "vpa" : "bank_account",
  );

  onSubmit();
  const result = await razorpayPayouts.createPayout({
    fundAccountId: account.razorpayFundAccId,
    amount: payout.amountPaise,
    currency: SETTLEMENT_CURRENCY,
    mode,
    purpose: "payout",
    queueIfLowBalance: true,
    referenceId: payout.id,
    idempotencyKey:
      payout.idempotencyKey ||
      razorpayPayouts.generateIdempotencyKey(payout.id),
    notes: {
      payoutId: payout.id,
      source: "familiarise_platform",
    },
    ...(deadlineAt === undefined ? {} : { deadlineAt }),
    signal,
    beforeSend,
  });

  return { id: result.id, status: result.status };
}

/** RazorpayX's status in the submission reply; a failed write is reported once per run and never fails the send. */
async function recordSubmittedStatus(
  payoutId: string,
  status: string,
  failures: RunFailureReporter,
): Promise<void> {
  await recordGatewayPayoutStatus(
    prisma,
    { rail: "expert", id: payoutId },
    status,
  ).catch((err: unknown) =>
    failures.add(
      "payout.gateway-status-unrecorded",
      err,
      { payoutId, status },
      { level: "warning" },
    ),
  );
}

export async function reportUnknownPayoutStatus(input: {
  provider: PaymentGateway;
  providerPayoutId: string;
  status: string;
  eventType?: string;
}): Promise<void> {
  Sentry.addBreadcrumb({
    category: "payouts",
    level: "warning",
    message: `Unknown ${input.provider} payout status "${input.status}"`,
    data: input,
  });
  await recordSystemEvent({
    category: "PAYOUT",
    severity: "WARN",
    message: `Unknown ${input.provider} payout status "${input.status}" for ${input.providerPayoutId}; status left unchanged`,
    context: input,
  });
}

function mapWebhookPayoutStatus(status: string): PayoutStatus | null {
  switch (status) {
    case "COMPLETED":
      return PayoutStatus.COMPLETED;
    case "FAILED":
      return PayoutStatus.FAILED;
    case "CANCELLED":
      return PayoutStatus.CANCELLED;
    case "PROCESSING":
      return PayoutStatus.PROCESSING;
    case "PENDING":
      return PayoutStatus.PENDING;
    default:
      return null;
  }
}

async function loadCompletionEarningsForShortfall(
  tx: Tx,
  payoutId: string,
  fallbackEarnings: unknown,
): Promise<
  Array<{ expertSharePaise: number; refundedSharePaise?: number | null }>
> {
  if (typeof tx.expertEarnings.findMany === "function") {
    return await tx.expertEarnings.findMany({
      where: { payoutId },
      select: {
        expertSharePaise: true,
        refundedSharePaise: true,
      },
    });
  }
  if (
    Array.isArray(fallbackEarnings) &&
    fallbackEarnings.length > 0 &&
    typeof (fallbackEarnings[0] as { expertSharePaise?: unknown })
      ?.expertSharePaise === "number"
  ) {
    return fallbackEarnings as Array<{
      expertSharePaise: number;
      refundedSharePaise?: number | null;
    }>;
  }
  return [];
}

function isTdsCatchUpRace(err: unknown): boolean {
  return (
    isUniqueViolationOn(err, "tdsCatchUpFy") ||
    isUniqueViolationOn(err, "expert_payout_one_tds_catch_up_per_fy")
  );
}

/** A payout whose TDS absorbs all of it moves no cash, so it completes here instead of at the gateway. */
async function completeZeroCashExpertPayout(payoutId: string): Promise<void> {
  let stagedNotice: StagedExpertPayoutNotice | null = null;
  await withSerializableRetry(() => {
    stagedNotice = null;
    return prisma.$transaction(
      async (tx) => {
        const { count } = await tx.expertPayout.updateMany({
          where: {
            id: payoutId,
            status: PayoutStatus.PROCESSING,
            ...NOT_PARKED,
          },
          data: { status: PayoutStatus.COMPLETED, processedAt: new Date() },
        });
        if (count === 0) return;
        const row = await tx.expertPayout.findUniqueOrThrow({
          where: { id: payoutId },
          include: { earnings: true },
        });
        await completeExpertPayoutInTx(tx, row);
        stagedNotice = await stageExpertPayoutNotice(tx, {
          expertProfileId: row.expertProfileId,
          payoutId,
          status: "COMPLETED",
          amountPaise: row.amountPaise,
          currency: SETTLEMENT_CURRENCY,
          method: row.method,
          withheldText: formatNotificationMoney(
            row.tdsAmountPaise,
            SETTLEMENT_CURRENCY,
          ),
        });
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
    );
  });
  await flushExpertPayoutNotice(stagedNotice);
}

async function completeExpertPayoutInTx(
  tx: Tx,
  matched: {
    id: string;
    expertProfileId: string;
    amountPaise: number;
    tdsAmountPaise: number;
    tdsRateAppliedBps: number | null;
    tdsCreditPaise?: number;
    tdsDeductedAt?: Date | null;
    earnings?: unknown;
  },
  /** What the platform pays of it itself: pay it left with the expert, whose share a failure had reversed. */
  borneByPlatformPaise = 0,
): Promise<void> {
  const { financialYear, quarter, start, end } = resolveCompletionTdsWindow(
    matched.tdsDeductedAt ?? undefined,
  );
  const creditPaise = matched.tdsCreditPaise ?? 0;
  const previousCompletedPayouts = await tx.expertPayout.aggregate({
    where: {
      expertProfileId: matched.expertProfileId,
      status: PayoutStatus.COMPLETED,
      // A prior payout counts toward the year its own TDS was deducted in.
      ...payoutsDeductedWithin(start, end),
      id: { not: matched.id },
    },
    _sum: { amountPaise: true },
  });
  const cumulativeCreditedPayments =
    sumPaise(previousCompletedPayouts._sum.amountPaise) + matched.amountPaise;

  await tx.expertEarnings.updateMany({
    where: { payoutId: matched.id, status: EarningStatus.BATCHED },
    data: {
      status: EarningStatus.PAID,
      paidAt: new Date(),
    },
  });

  // Re-verify sum(expertSharePaise - refundedSharePaise) across the batch's
  // earnings at completion time. If a late refund cascaded while
  // the payout was in flight at the gateway, accrue the shortfall into
  // clawbackAmountPaise and emit a WARN SystemEvent.
  const completionEarnings = await loadCompletionEarningsForShortfall(
    tx,
    matched.id,
    matched.earnings,
  );
  const loaderAvailable =
    typeof tx.expertEarnings.findMany === "function" ||
    completionEarnings.length > 0;
  let shortfallPaise = 0;
  if (loaderAvailable) {
    const owedPaise = completionEarnings.reduce(
      (sum, e) =>
        sum + Math.max(0, e.expertSharePaise - (e.refundedSharePaise ?? 0)),
      0,
    );
    if (owedPaise + borneByPlatformPaise < matched.amountPaise) {
      shortfallPaise = matched.amountPaise - owedPaise - borneByPlatformPaise;
      if (typeof tx.expertPayout.update === "function") {
        await tx.expertPayout.update({
          where: { id: matched.id },
          data: { clawbackAmountPaise: { increment: shortfallPaise } },
        });
      } else {
        await tx.expertPayout.updateMany({
          where: { id: matched.id },
          data: { clawbackAmountPaise: { increment: shortfallPaise } },
        });
      }
      await postExpertPayoutClawback(tx, {
        refundId: `shortfall:${matched.id}`,
        expertPayoutId: matched.id,
        expertProfileId: matched.expertProfileId,
        amountPaise: shortfallPaise,
        reason: "in-flight refund shortfall at payout completion",
      });
      await recordSystemEventSafe({
        db: tx,
        category: "PAYOUT",
        severity: "WARN",
        message: `PAYOUT_COMPLETION_EARNINGS_SHORTFALL: payout ${matched.id} completed for ${matched.amountPaise}p while earnings owe ${owedPaise}p (clawback +${shortfallPaise}p)`,
        context: {
          payoutId: matched.id,
          expertProfileId: matched.expertProfileId,
          disbursedPaise: matched.amountPaise,
          owedPaise,
          shortfallPaise,
        },
      });
    }
  }

  // The recovered slice already left the payable when the payout was built.
  const recoveredPaise = await clawbackRecoveredPaise(tx, matched.id);
  if (matched.amountPaise - recoveredPaise > 0) {
    const tdsPaise = (matched.tdsAmountPaise ?? 0) - creditPaise;
    const cashPaise = matched.amountPaise - tdsPaise - recoveredPaise;
    await postLedgerTxn(tx, {
      idempotencyKey: `payout:${matched.id}`,
      kind: "PAYOUT",
      payoutId: matched.id,
      postings: buildPayoutCompletionPostings({
        payableAccount: {
          kind: "EXPERT_PAYABLE",
          expertProfileId: matched.expertProfileId,
        },
        grossPayablePaise: matched.amountPaise - recoveredPaise,
        netCashPaise: cashPaise,
        tdsPaise,
      }),
    });
  }

  // Excess FY TDS returned on this payout files as a negative record, like a refund reversal.
  if (creditPaise > 0) {
    await tx.tDSRecord.deleteMany({
      where: { payoutId: matched.id, isReversal: true },
    });
    const credit = await tx.tDSRecord.create({
      data: {
        expertProfileId: matched.expertProfileId,
        financialYear,
        quarter,
        cumulativeAmountCreditedPaise: cumulativeCreditedPayments,
        tdsAmountPaise: -creditPaise,
        tdsRateBps: matched.tdsRateAppliedBps ?? 0,
        tdsSection: "194O",
        payoutId: matched.id,
        isReversal: true,
      },
    });
    await tx.tdsAdjustment.create({
      data: {
        expertProfileId: matched.expertProfileId,
        tdsRecordId: credit.id,
        payoutId: matched.id,
        financialYear,
        quarter,
        amountPaise: -creditPaise,
        reason:
          "194-O threshold credit — FY gross fell back to ₹5L or below after refunds",
      },
    });
  }

  if (matched.tdsAmountPaise > 0 && matched.tdsRateAppliedBps) {
    await tx.tDSRecord.deleteMany({
      where: { payoutId: matched.id, isReversal: false },
    });

    await recordTDSDeduction({
      expertProfileId: matched.expertProfileId,
      financialYear,
      quarter,
      tdsAmountPaise: matched.tdsAmountPaise,
      tdsRateBps: matched.tdsRateAppliedBps,
      cumulativeAmountCreditedPaise: cumulativeCreditedPayments,
      payoutId: matched.id,
      tdsSection: "194O",
      db: tx,
    });
  }
}

/** The columns the failing update writes for a classified failure, so the class and its date land together. */
function failureFields(failure: ClassifiedFailure) {
  return {
    failureClass: failure.cls,
    failureCode: failure.code,
    failureSource: failure.source,
    failedAt: new Date(),
  } satisfies Prisma.ExpertPayoutUpdateManyMutationInput;
}

/** Which approved notice a failure of this attempt carries. */
function failureNoticeKind(
  failure: ClassifiedFailure,
  attempt: number,
): PayoutFailureNoticeKind {
  if (failure.cls === "BAD_ACCOUNT") return "BAD_ACCOUNT";
  if (failure.cls === "TRANSIENT") {
    return attempt >= MAX_PAYOUT_ATTEMPTS ? "RETRIES_EXHAUSTED" : "RETRYING";
  }
  return "OTHER";
}

/**
 * The approved sentence for a failure. A transient failure promises a retry, or after the third the weekly
 * payout; when the stop switch or the expert's pause holds every payout, or the account it went to is no
 * longer the verified default out of any hold, that promise cannot be kept, so only its first sentence is sent.
 */
async function failureNoticeMessage(
  tx: Tx,
  input: {
    failure: ClassifiedFailure;
    attempt: number;
    amountPaise: number;
    expertProfileId: string;
    payoutAccountId: string | null;
    sentFundAccountId: string | null;
  },
): Promise<string> {
  const kind = failureNoticeKind(input.failure, input.attempt);
  const first = payoutFailureFirstSentence(
    kind,
    input.amountPaise,
    input.failure.code,
  );
  if (await wasSentToEarlierAccount(tx, input)) {
    return goesToCurrentAccount(first);
  }
  if (
    (kind === "RETRYING" || kind === "RETRIES_EXHAUSTED") &&
    !(await promiseCanBeKept(tx, input))
  ) {
    return first;
  }
  return payoutFailureMessage(kind, input.amountPaise, input.failure.code);
}

/** The expert changed their account after this payout was sent, so its money goes to the one they use now. */
async function wasSentToEarlierAccount(
  tx: Tx,
  sent: { payoutAccountId: string | null; sentFundAccountId: string | null },
): Promise<boolean> {
  if (!sent.sentFundAccountId) return false;
  const account = sent.payoutAccountId
    ? await tx.payoutAccount.findUnique({
        where: { id: sent.payoutAccountId },
        select: { isDefault: true },
      })
    : null;
  return wentToEarlierAccount(sent.sentFundAccountId, account);
}

/** Payouts are running for the expert, and the payout's account is still their verified default out of any hold. */
async function promiseCanBeKept(
  tx: Tx,
  input: { expertProfileId: string; payoutAccountId: string | null },
): Promise<boolean> {
  if (await expertSendHeld(tx, input.expertProfileId)) return false;
  const account = input.payoutAccountId
    ? await tx.payoutAccount.findUnique({
        where: { id: input.payoutAccountId },
        select: {
          isDefault: true,
          isVerified: true,
          payoutsFrozenAt: true,
          payoutsAllowedFromAt: true,
        },
      })
    : null;
  return (
    !!account &&
    account.isDefault &&
    account.isVerified &&
    payoutAccountHold(account) === null
  );
}

/**
 * The account the bank refused is left as an invalid validation answer leaves it: unverified, with its name
 * check and any administrator's decision cleared, so the expert's next validation is scored from the start.
 * A validation already waiting keeps its slot. The caller holds the expert's payout lock.
 */
async function unverifyAccountTheBankRefused(
  tx: Tx,
  input: {
    payoutId: string;
    expertProfileId: string;
    payoutAccountId: string | null;
    failureCode: string | null;
  },
): Promise<void> {
  if (!input.payoutAccountId) {
    await recordSystemEventSafe({
      db: tx,
      category: "PAYOUT",
      severity: "WARN",
      message: `PAYOUT_BAD_ACCOUNT_NO_ACCOUNT_SNAPSHOT: payout ${input.payoutId} failed for a bad account and names no payout account, so none was made unverified`,
      context: { ...input },
    });
    return;
  }
  const { count } = await tx.payoutAccount.updateMany({
    where: { id: input.payoutAccountId, isVerified: true },
    data: {
      ...validationFields(null, { valid: false, registeredName: null }, false),
      pendingValidationId: undefined,
      pendingValidationAt: undefined,
    },
  });
  if (count === 0) return;
  await recordSystemEventSafe({
    db: tx,
    category: "PAYOUT",
    severity: "INFO",
    message: `PAYOUT_ACCOUNT_UNVERIFIED_BY_BANK: the bank refused payout ${input.payoutId} (${input.failureCode ?? "no code"}); account ${input.payoutAccountId} is unverified until the expert verifies it again`,
    context: { ...input },
  });
}

/**
 * What a failure RazorpayX reported means, applied in the failing transaction after its compare-and-set:
 * a bad account is made unverified, a third transient failure ends the retries, an unknown code is recorded.
 */
async function applyFailureClassInTx(
  tx: Tx,
  input: {
    payoutId: string;
    expertProfileId: string;
    payoutAccountId: string | null;
    attempt: number;
    failure: ClassifiedFailure;
  },
): Promise<void> {
  const { failure } = input;
  if (!failure.known) {
    await recordSystemEventSafe({
      db: tx,
      category: "PAYOUT",
      severity: "WARN",
      message: `PAYOUT_FAILURE_CODE_UNKNOWN: payout ${input.payoutId} failed with RazorpayX reason "${failure.code}" (${failure.source ?? "no source"}), not in the classification table; treated as OTHER`,
      context: {
        payoutId: input.payoutId,
        failureCode: failure.code,
        failureSource: failure.source,
      },
    });
  }
  if (failure.cls === "BAD_ACCOUNT") {
    await unverifyAccountTheBankRefused(tx, {
      payoutId: input.payoutId,
      expertProfileId: input.expertProfileId,
      payoutAccountId: input.payoutAccountId,
      failureCode: failure.code,
    });
  }
  if (failure.cls === "TRANSIENT" && input.attempt >= MAX_PAYOUT_ATTEMPTS) {
    await recordSystemEventSafe({
      db: tx,
      category: "PAYOUT",
      severity: "WARN",
      message: `PAYOUT_RETRIES_EXHAUSTED: payout ${input.payoutId} failed transiently on attempt ${input.attempt}; its earnings wait for the weekly batch`,
      context: {
        payoutId: input.payoutId,
        attempt: input.attempt,
        failureCode: failure.code,
      },
    });
  }
}

/** The class of a failure the caller reports; with no report it is RazorpayX's failure with no reason code. */
function classifyReported(
  failure: GatewayFailure | undefined,
  status: "FAILED" | "CANCELLED",
): ClassifiedFailure {
  return classifyPayoutFailure(
    failure ?? {
      code: null,
      source: null,
      gatewayStatus: status === "CANCELLED" ? "cancelled" : "failed",
    },
  );
}

async function failOrCancelExpertPayoutInTx(
  tx: Tx,
  payoutId: string,
  outcome: "FAILED" | "CANCELLED" | "REVERSED",
): Promise<void> {
  await returnExpertShares(tx, payoutId);

  await tx.tDSRecord.deleteMany({
    where: { payoutId },
  });

  if (outcome !== "FAILED") {
    await tx.expertPayout.update({
      where: { id: payoutId },
      data: NOTHING_WITHHELD,
    });
  }

  await releaseClawbackRecovery(tx, payoutId);
}

/**
 * The gateway paid a payout we had already failed and released: it completes on
 * the amounts it was submitted with. The earnings still unpaid re-attach, the
 * clawback it netted is taken again, the platform bears again what it had left with the expert, and the completion
 * shortfall claws back the rest.
 */
async function completeLocallyFailedPayoutInTx(
  tx: Tx,
  input: {
    payoutId: string;
    providerPayoutId: string;
    gatewayUtr?: string;
    stampProviderId: boolean;
  },
): Promise<StagedExpertPayoutNotice | null> {
  const { payoutId, providerPayoutId } = input;
  const staged = await tx.expertPayout.findUniqueOrThrow({
    where: { id: payoutId },
    select: { expertProfileId: true, tdsCatchUpFy: true },
  });
  // One live payout per year holds the TDS catch-up; a payout made since then may have taken it.
  const catchUpTaken =
    !!staged.tdsCatchUpFy &&
    (await tx.expertPayout.findFirst({
      where: {
        id: { not: payoutId },
        expertProfileId: staged.expertProfileId,
        tdsCatchUpFy: staged.tdsCatchUpFy,
        status: { in: [PayoutStatus.PROCESSING, PayoutStatus.COMPLETED] },
      },
      select: { id: true },
    })) !== null;
  const { count } = await tx.expertPayout.updateMany({
    where: {
      id: payoutId,
      status: PayoutStatus.FAILED,
      ...(input.stampProviderId ? { providerPayoutId: null } : {}),
    },
    data: {
      status: PayoutStatus.COMPLETED,
      processedAt: new Date(),
      ...(catchUpTaken ? { tdsCatchUpFy: null } : {}),
      ...(input.gatewayUtr ? { gatewayUtr: input.gatewayUtr } : {}),
      ...(input.stampProviderId ? { providerPayoutId } : {}),
    },
  });
  if (count === 0) return null;

  const reattached = await tx.expertEarnings.updateMany({
    where: {
      releasedFromPayoutId: payoutId,
      status: { in: [EarningStatus.READY, EarningStatus.PENDING] },
      payoutId: null,
    },
    data: { payoutId, status: EarningStatus.BATCHED },
  });
  const row = await tx.expertPayout.findUniqueOrThrow({
    where: { id: payoutId },
    include: { earnings: true },
  });
  const reattachedPaise = row.earnings.reduce(
    (s, e) => s + Math.max(0, e.expertSharePaise - e.refundedSharePaise),
    0,
  );
  await retakeClawbackRecovery(tx, payoutId);
  const borneByPlatformPaise = await bearKeptPayAgain(tx, payoutId);
  await completeExpertPayoutInTx(tx, row, borneByPlatformPaise);
  await followConfirmedPayout(tx, { payoutId });

  const context = {
    payoutId,
    providerPayoutId,
    reattachedEarnings: reattached.count,
    borneByPlatformPaise,
    clawbackPaise: Math.max(
      0,
      row.amountPaise - reattachedPaise - borneByPlatformPaise,
    ),
    submittedPaise: row.netAmountPaise,
    tdsPaise: row.tdsAmountPaise,
  };
  await recordSystemEventSafe({
    db: tx,
    category: "PAYOUT",
    severity: "ERROR",
    message: `PAYOUT_COMPLETED_AFTER_LOCAL_FAILED: gateway processed ${providerPayoutId} for payout ${payoutId} already marked FAILED; re-attached ${reattached.count} earning(s), clawback ${context.clawbackPaise}p`,
    context,
  });
  reportSentryMessage("PAYOUT_COMPLETED_AFTER_LOCAL_FAILED", {
    subsystem: "payments",
    level: "error",
    extra: context,
  });

  return stageExpertPayoutNotice(tx, {
    expertProfileId: row.expertProfileId,
    payoutId,
    status: "COMPLETED",
    amountPaise: row.amountPaise,
    currency: SETTLEMENT_CURRENCY,
    method: row.method,
    ...(row.tdsAmountPaise > 0
      ? {
          withheldText: formatNotificationMoney(
            row.tdsAmountPaise,
            SETTLEMENT_CURRENCY,
          ),
        }
      : {}),
  });
}

export async function handlePayoutWebhook(
  _provider: PaymentGateway,
  providerPayoutId: string,
  status: "PENDING" | "PROCESSING" | "COMPLETED" | "FAILED" | "CANCELLED",
  failureReason?: string,
  gatewayUtr?: string,
  referenceId?: string,
  /** RazorpayX's reason code and source for a failure, rejection or cancellation. */
  failure?: GatewayFailure,
): Promise<string | null> {
  let payout = await prisma.expertPayout.findFirst({
    where: { providerPayoutId },
    include: { earnings: true },
  });
  let stampProviderId = false;
  if (!payout && referenceId && isId(referenceId)) {
    payout = await prisma.expertPayout.findFirst({
      where: { id: referenceId, provider: _provider, providerPayoutId: null },
      include: { earnings: true },
    });
    stampProviderId = payout !== null;
  }

  if (!payout) {
    await recordSystemEvent({
      category: "PAYOUT",
      severity:
        status === "PENDING" || status === "PROCESSING" ? "WARN" : "ERROR",
      message: `Payout webhook ${status} matched no expert payout (provider id ${providerPayoutId}, reference ${referenceId ?? "none"})`,
      context: { provider: _provider, providerPayoutId, referenceId, status },
    });
    reportSentryMessage("Payout webhook matched no expert payout", {
      subsystem: "payments",
      level: "warning",
      extra: { providerPayoutId, referenceId, status },
    });
    return null;
  }
  const matched = payout;

  const payoutStatus = mapWebhookPayoutStatus(status);
  if (!payoutStatus) {
    await reportUnknownPayoutStatus({
      provider: _provider,
      providerPayoutId,
      status: String(status),
    });
    return stampProviderId ? null : matched.id;
  }

  const stampWhere = stampProviderId ? { providerPayoutId: null } : {};
  const stampData = stampProviderId ? { providerPayoutId } : {};
  const failed =
    payoutStatus === PayoutStatus.FAILED ||
    payoutStatus === PayoutStatus.CANCELLED
      ? classifyReported(
          failure,
          payoutStatus === PayoutStatus.CANCELLED ? "CANCELLED" : "FAILED",
        )
      : null;

  async function backfillCompletedPayoutUtr(tx: Tx): Promise<void> {
    if (!gatewayUtr) return;
    await tx.expertPayout.updateMany({
      where: {
        id: matched.id,
        status: PayoutStatus.COMPLETED,
        gatewayUtr: null,
      },
      data: { gatewayUtr },
    });
  }

  let stagedNotice: StagedExpertPayoutNotice | null = null;
  // A row found by its reference is ours only once this call binds the RazorpayX id to it.
  let bound = !stampProviderId;
  await withSerializableRetry(() => {
    stagedNotice = null;
    bound = !stampProviderId;
    return prisma.$transaction(
      async (tx) => {
        // A bad account is unverified under the expert's payout lock, taken before the payout row as every account writer does.
        if (failed?.cls === "BAD_ACCOUNT") {
          await lockExpertPayoutDefault(tx, matched.expertProfileId);
        }
        const terminalIncoming =
          payoutStatus === PayoutStatus.COMPLETED ||
          payoutStatus === PayoutStatus.FAILED ||
          payoutStatus === PayoutStatus.CANCELLED;
        const excludedStatuses: PayoutStatus[] = [
          PayoutStatus.COMPLETED,
          PayoutStatus.CANCELLED,
          PayoutStatus.REVERSED,
          PayoutStatus.FAILED,
        ];
        const { count } = await tx.expertPayout.updateMany({
          where: {
            id: matched.id,
            ...stampWhere,
            status: terminalIncoming
              ? {
                  notIn: excludedStatuses,
                }
              : { in: [PayoutStatus.PROCESSING] },
          },
          data: {
            status: terminalIncoming ? payoutStatus : PayoutStatus.PROCESSING,
            processedAt:
              payoutStatus === PayoutStatus.COMPLETED ? new Date() : undefined,
            // Only an outcome writes a reason, and the gateway's own outcome ends an operator's wait.
            failureReason: terminalIncoming ? failureReason : undefined,
            needsReconciliationAt: terminalIncoming ? null : undefined,
            gatewayUtr:
              payoutStatus === PayoutStatus.COMPLETED && gatewayUtr
                ? gatewayUtr
                : undefined,
            ...(failed ? failureFields(failed) : {}),
            ...stampData,
          },
        });

        if (count === 0) {
          if (payoutStatus === PayoutStatus.COMPLETED) {
            await backfillCompletedPayoutUtr(tx);
            const current =
              (await tx.expertPayout.findFirst({
                where: { id: matched.id },
                select: { status: true },
              })) ?? matched;
            if (current.status === PayoutStatus.FAILED) {
              stagedNotice = await completeLocallyFailedPayoutInTx(tx, {
                payoutId: matched.id,
                providerPayoutId,
                gatewayUtr,
                stampProviderId,
              });
              bound ||= stagedNotice !== null;
              return stagedNotice !== null;
            }
          }
          console.log(
            `Payout ${matched.id} already in terminal state, skipping duplicate ${status} webhook`,
          );
          reportSentryMessage("Payout webhook idempotency short-circuit", {
            subsystem: "payments",
            expected: true,
            extra: { payoutId: matched.id, status },
          });
          return false;
        }
        bound = true;

        if (payoutStatus === PayoutStatus.COMPLETED) {
          await completeExpertPayoutInTx(tx, matched);
          stagedNotice = await stageExpertPayoutNotice(tx, {
            expertProfileId: matched.expertProfileId,
            payoutId: matched.id,
            status: "COMPLETED",
            amountPaise: Number(matched.amountPaise),
            currency: SETTLEMENT_CURRENCY,
            method: matched.method,
            ...(matched.tdsAmountPaise > 0
              ? {
                  withheldText: formatNotificationMoney(
                    matched.tdsAmountPaise,
                    SETTLEMENT_CURRENCY,
                  ),
                }
              : {}),
          });
          return true;
        }

        if (
          failed &&
          (payoutStatus === PayoutStatus.FAILED ||
            payoutStatus === PayoutStatus.CANCELLED)
        ) {
          await failOrCancelExpertPayoutInTx(tx, matched.id, payoutStatus);
          await applyFailureClassInTx(tx, {
            payoutId: matched.id,
            expertProfileId: matched.expertProfileId,
            payoutAccountId: matched.payoutAccountId,
            attempt: matched.attempt,
            failure: failed,
          });
          stagedNotice = await stageExpertPayoutNotice(tx, {
            expertProfileId: matched.expertProfileId,
            payoutId: matched.id,
            status: "FAILED",
            amountPaise: Number(matched.amountPaise),
            currency: SETTLEMENT_CURRENCY,
            method: matched.method,
            reason: failureReason,
            message: await failureNoticeMessage(tx, {
              failure: failed,
              attempt: matched.attempt,
              amountPaise: Number(matched.amountPaise),
              expertProfileId: matched.expertProfileId,
              payoutAccountId: matched.payoutAccountId,
              sentFundAccountId: matched.sentFundAccountId,
            }),
          });
        }
        return true;
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
    );
  });

  await flushExpertPayoutNotice(stagedNotice);
  return bound ? matched.id : null;
}

export async function markExpertPayoutReversed(
  providerPayoutId: string,
  reason: string,
  referenceId?: string,
  /** RazorpayX's reason code and source for the return. */
  failure?: GatewayFailure,
): Promise<{ wasNoOp: boolean; payoutId?: string }> {
  const returned = classifyPayoutFailure(
    failure ?? { code: null, source: null, gatewayStatus: "reversed" },
  );
  // After completion the money is back, so nothing is retried: a bad account is unverified, anything else freezes.
  const returnedAfterCompletion: ClassifiedFailure =
    returned.cls === "BAD_ACCOUNT" ? returned : { ...returned, cls: "OTHER" };
  let stagedNotice: StagedExpertPayoutNotice | null = null;
  const result = await withSerializableRetry(() => {
    stagedNotice = null;
    return prisma.$transaction(
      async (tx) => {
        const selectShape = {
          id: true,
          expertProfileId: true,
          amountPaise: true,
          tdsAmountPaise: true,
          tdsCreditPaise: true,
          tdsRateAppliedBps: true,
          tdsFinancialYear: true,
          method: true,
          payoutAccountId: true,
          sentFundAccountId: true,
          attempt: true,
        } as const;
        let payout = await tx.expertPayout.findFirst({
          where: { providerPayoutId },
          select: selectShape,
        });
        let stampProviderId = false;
        if (!payout && referenceId && isId(referenceId)) {
          payout = await tx.expertPayout.findFirst({
            where: { id: referenceId, providerPayoutId: null },
            select: selectShape,
          });
          if (payout) {
            stampProviderId = true;
          }
        }
        if (!payout) {
          console.warn(
            `[payouts] markExpertPayoutReversed: payout not found for provider ID ${providerPayoutId}`,
          );
          reportSentryMessage(
            "markExpertPayoutReversed: payout not found for provider ID",
            {
              subsystem: "payments",
              level: "warning",
              extra: { providerPayoutId, referenceId },
            },
          );
          return { wasNoOp: true };
        }

        const stampWhere = stampProviderId ? { providerPayoutId: null } : {};
        const stampData = stampProviderId ? { providerPayoutId } : {};
        if (returned.cls === "BAD_ACCOUNT") {
          await lockExpertPayoutDefault(tx, payout.expertProfileId);
        }

        // 1. Post-settlement reversal (COMPLETED → REVERSED): post inverse journal and reopen PAID → READY.
        const claimCompleted = await tx.expertPayout.updateMany({
          where: {
            id: payout.id,
            status: PayoutStatus.COMPLETED,
            ...stampWhere,
          },
          data: {
            status: PayoutStatus.REVERSED,
            failureReason: reason.slice(0, 500),
            ...failureFields(returnedAfterCompletion),
            ...stampData,
          },
        });
        if (claimCompleted.count > 0) {
          // Linked to this payout so its notice reads true while the money waits; `processedAt` keeps it from any retry.
          await returnExpertShares(tx, payout.id, "PAID");

          const recoveredPaise = await clawbackRecoveredPaise(tx, payout.id);
          if (payout.amountPaise - recoveredPaise > 0) {
            const tdsPaise =
              (payout.tdsAmountPaise ?? 0) - (payout.tdsCreditPaise ?? 0);
            const cashPaise = payout.amountPaise - tdsPaise - recoveredPaise;
            await postLedgerTxn(tx, {
              idempotencyKey: `payout-reversal:${payout.id}`,
              kind: "PAYOUT",
              payoutId: payout.id,
              postings: buildPayoutReversalPostings({
                payableAccount: {
                  kind: "EXPERT_PAYABLE",
                  expertProfileId: payout.expertProfileId,
                },
                grossPayablePaise: payout.amountPaise - recoveredPaise,
                netCashPaise: cashPaise,
                tdsPaise,
              }),
            });
          }
          await returnPayoutFee(tx, {
            id: payout.id,
            gatewayPayoutId: providerPayoutId,
          });

          if ((payout.tdsAmountPaise ?? 0) > 0 && tx.tDSRecord) {
            await recordTdsReversal(tx, {
              payoutId: payout.id,
              expertProfileId: payout.expertProfileId,
            });
          }
          // A returned credit payout re-owes the credited TDS; the next payout recomputes it.
          if ((payout.tdsCreditPaise ?? 0) > 0) {
            await recordTDSDeduction({
              expertProfileId: payout.expertProfileId,
              financialYear: getIndianFinancialYear(),
              tdsAmountPaise: payout.tdsCreditPaise,
              tdsRateBps: payout.tdsRateAppliedBps ?? 0,
              cumulativeAmountCreditedPaise: 0,
              payoutId: payout.id,
              tdsSection: "194O",
              db: tx,
            });
          }

          await releaseClawbackRecovery(tx, payout.id);
          const voided = await voidClawbacksRaisedOnPayout(tx, {
            payoutId: payout.id,
            expertProfileId: payout.expertProfileId,
          });
          if (voided.alreadyRecoveredPaise > 0) {
            await recordSystemEventSafe({
              db: tx,
              category: "PAYOUT",
              severity: "ERROR",
              message: `PAYOUT_REVERSED_CLAWBACK_ALREADY_RECOVERED: payout ${payout.id} was reversed after ${voided.alreadyRecoveredPaise}p of the clawbacks raised on it had been recovered from later payouts; that sum is owed back to the expert`,
              context: {
                payoutId: payout.id,
                expertProfileId: payout.expertProfileId,
                ...voided,
              },
            });
          }

          await applyFailureClassInTx(tx, {
            payoutId: payout.id,
            expertProfileId: payout.expertProfileId,
            payoutAccountId: payout.payoutAccountId,
            attempt: payout.attempt,
            failure: returnedAfterCompletion,
          });
          const earlierAccount = await wasSentToEarlierAccount(tx, payout);
          if (returnedAfterCompletion.cls === "BAD_ACCOUNT") {
            stagedNotice = await stageExpertPayoutNotice(tx, {
              expertProfileId: payout.expertProfileId,
              payoutId: payout.id,
              status: "REVERSED",
              amountPaise: Number(payout.amountPaise),
              currency: SETTLEMENT_CURRENCY,
              method: payout.method,
              reason,
              message: earlierAccount
                ? goesToCurrentAccount(
                    payoutFailureFirstSentence(
                      "BAD_ACCOUNT",
                      Number(payout.amountPaise),
                      returnedAfterCompletion.code,
                    ),
                  )
                : payoutFailureMessage(
                    "BAD_ACCOUNT",
                    Number(payout.amountPaise),
                    returnedAfterCompletion.code,
                  ),
            });
            return { wasNoOp: false, payoutId: payout.id };
          }

          // The account this payout was sent to returned the money: nothing is sent there again until an admin lifts the freeze.
          // Its pause is no news to an expert who uses another account now: they read where the money goes.
          const accountPaused =
            payout.payoutAccountId !== null && !earlierAccount;
          if (payout.payoutAccountId) {
            await tx.payoutAccount.updateMany({
              where: { id: payout.payoutAccountId, payoutsFrozenAt: null },
              data: { payoutsFrozenAt: new Date() },
            });
          } else {
            await recordSystemEventSafe({
              db: tx,
              category: "PAYOUT",
              severity: "ERROR",
              message: `PAYOUT_REVERSED_NO_ACCOUNT_SNAPSHOT: payout ${payout.id} was returned by the bank and names no payout account, so none was frozen`,
              context: {
                payoutId: payout.id,
                expertProfileId: payout.expertProfileId,
              },
            });
          }

          stagedNotice = await stageExpertPayoutNotice(tx, {
            expertProfileId: payout.expertProfileId,
            payoutId: payout.id,
            status: "REVERSED",
            amountPaise: Number(payout.amountPaise),
            currency: SETTLEMENT_CURRENCY,
            method: payout.method,
            reason: accountPaused
              ? PAYOUT_ACCOUNT_PAUSED_NOTICE.EXPERT
              : reason,
            accountPaused,
            ...(earlierAccount
              ? {
                  message: goesToCurrentAccount(
                    payoutReturnedFirstSentence(Number(payout.amountPaise)),
                  ),
                }
              : {}),
          });

          console.log(
            `↩️  Expert payout ${payout.id} reversed after completion (provider=${providerPayoutId}): ${reason.slice(0, 200)}`,
          );

          return { wasNoOp: false, payoutId: payout.id };
        }

        // 2. Pre-settlement reversal ([PENDING, PROCESSING] → REVERSED): detach BATCHED → READY without inverse journal.
        const claimPreSettlement = await tx.expertPayout.updateMany({
          where: {
            id: payout.id,
            status: { in: [PayoutStatus.PENDING, PayoutStatus.PROCESSING] },
            ...stampWhere,
          },
          data: {
            status: PayoutStatus.REVERSED,
            failureReason: reason.slice(0, 500),
            needsReconciliationAt: null,
            ...failureFields(returned),
            ...stampData,
          },
        });
        if (claimPreSettlement.count > 0) {
          await failOrCancelExpertPayoutInTx(tx, payout.id, "REVERSED");
          await applyFailureClassInTx(tx, {
            payoutId: payout.id,
            expertProfileId: payout.expertProfileId,
            payoutAccountId: payout.payoutAccountId,
            attempt: payout.attempt,
            failure: returned,
          });
          stagedNotice = await stageExpertPayoutNotice(tx, {
            expertProfileId: payout.expertProfileId,
            payoutId: payout.id,
            status: "REVERSED",
            amountPaise: Number(payout.amountPaise),
            currency: SETTLEMENT_CURRENCY,
            method: payout.method,
            reason,
            message: await failureNoticeMessage(tx, {
              failure: returned,
              attempt: payout.attempt,
              amountPaise: Number(payout.amountPaise),
              expertProfileId: payout.expertProfileId,
              payoutAccountId: payout.payoutAccountId,
              sentFundAccountId: payout.sentFundAccountId,
            }),
          });
          console.log(
            `↩️  Expert payout ${payout.id} reversed prior to completion (provider=${providerPayoutId}): ${reason.slice(0, 200)}`,
          );
          return { wasNoOp: false, payoutId: payout.id };
        }

        reportSentryMessage("markExpertPayoutReversed: no-op (terminal)", {
          subsystem: "payments",
          expected: true,
          extra: { payoutId: payout.id },
        });
        return { wasNoOp: true };
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
    );
  });

  await flushExpertPayoutNotice(stagedNotice);

  return result;
}

export async function getPayoutStats() {
  const [pending, processing, completed, failed] = await Promise.all([
    prisma.expertPayout.aggregate({
      where: { status: PayoutStatus.PENDING },
      _sum: { amountPaise: true },
      _count: true,
    }),
    prisma.expertPayout.aggregate({
      where: { status: PayoutStatus.PROCESSING },
      _sum: { amountPaise: true },
      _count: true,
    }),
    prisma.expertPayout.aggregate({
      where: { status: PayoutStatus.COMPLETED },
      _sum: { amountPaise: true },
      _count: true,
    }),
    prisma.expertPayout.aggregate({
      where: { status: PayoutStatus.FAILED },
      _sum: { amountPaise: true },
      _count: true,
    }),
  ]);

  return {
    pending: {
      count: pending._count,
      amountPaise: sumPaise(pending._sum.amountPaise),
    },
    processing: {
      count: processing._count,
      amountPaise: sumPaise(processing._sum.amountPaise),
    },
    completed: {
      count: completed._count,
      amountPaise: sumPaise(completed._sum.amountPaise),
    },
    failed: {
      count: failed._count,
      amountPaise: sumPaise(failed._sum.amountPaise),
    },
  };
}

/** Expert-safe payout projection excluding internal gateway and dedupe identifiers. */
export const EXPERT_PAYOUT_SELECT = {
  id: true,
  status: true,
  amountPaise: true,
  tdsAmountPaise: true,
  netAmountPaise: true,
  tdsRateAppliedBps: true,
  tdsFinancialYear: true,
  processedAt: true,
  gatewayUtr: true,
  gatewayStatus: true,
  failureReason: true,
  mustPayByAt: true,
  isInstant: true,
  createdAt: true,
} as const;

/** What a failed or returned payout's line is read from (`payoutFailureLines`); stripped before a row leaves the server. */
export const PAYOUT_FAILURE_FACTS_SELECT = {
  failureClass: true,
  failureCode: true,
  attempt: true,
  retriedBy: { select: { id: true } },
  sentFundAccountId: true,
  payoutAccount: {
    select: {
      accountNumberLast4: true,
      isVerified: true,
      isDefault: true,
      payoutsFrozenAt: true,
      payoutsAllowedFromAt: true,
    },
  },
} as const satisfies Prisma.ExpertPayoutSelect;

export async function getExpertPayouts(
  expertProfileId: string,
  options: { take?: number } = {},
) {
  const { take = 50 } = options;
  const rows = await prisma.expertPayout.findMany({
    where: { expertProfileId },
    select: {
      ...EXPERT_PAYOUT_SELECT,
      providerPayoutId: true,
      ...PAYOUT_FAILURE_FACTS_SELECT,
    },
    orderBy: { createdAt: "desc" },
    take,
    relationLoadStrategy: "join",
  });
  return rows.map(withSubmittedFlag);
}

export type ExpertPayoutRow = Awaited<
  ReturnType<typeof getExpertPayouts>
>[number];
