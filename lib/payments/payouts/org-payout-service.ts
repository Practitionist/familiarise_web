/**
 * Organization Payout Service
 *
 * Orchestrates organization-level payout eligibility checks, atomic batch
 * creation (`READY → BATCHED`), gateway submission (`APPROVED → PROCESSING`),
 * stale-processing reconciliation, and completion/failure/reversal transitions.
 */

import {
  reportSentryError,
  reportSentryMessage,
} from "@/lib/observability/report";
import {
  recordSystemErrorSafe,
  recordSystemEventSafe,
} from "@/lib/enterprise/system-events";
import {
  createRunFailureReporter,
  type RunFailureReporter,
} from "@/lib/observability/run-failures";
import { isUniqueViolation } from "@/lib/db/pg-errors";
import {
  isTransientTransactionAbort,
  withSerializableRetry,
} from "@/lib/db/serializable-retry";
import prisma, { type PrismaLike, type Tx } from "@/lib/prisma";
import { Prisma } from "@prisma/client";
import type { PaymentGateway, PayoutStatus } from "@prisma/client";
import { acquireLock, releaseLock } from "@/lib/redis";
import { assertPayoutBalance, reportPayoutBalance } from "./balance-preflight";
import { PAYOUT_CONSTANTS } from "./constants";
import {
  lockPaymentsForMint,
  markOrgSendStarting,
  PayoutCreationStoppedError,
  readPayoutControls,
  lastBrakeCheck,
  readPayoutControlsForMint,
  SEND_START_REASONS,
  SendRefusedBeforeRequest,
  sendStartOrConflict,
} from "./payout-controls";
import { debitAccountFingerprint } from "./razorpay-payouts";
import {
  payoutAccountChangedAt,
  payoutAccountHold,
} from "./payout-requirements";
import {
  getIndianFinancialYear,
  recordOrgTDSDeduction,
  recordOrgTdsReversal,
} from "@/lib/payments/tax/tds-service";
import { resolveEffectiveTdsRate } from "@/lib/compliance/tds";
import { returnPayoutFee } from "@/lib/payments/ledger/payout-fee";
import { postLedgerTxn } from "@/lib/payments/ledger/post";
import {
  clawbackRecoveredPaise,
  recoverClawbackOnPayout,
  recoverablePaise,
  releaseClawbackRecovery,
  retakeClawbackRecovery,
  voidClawbacksRaisedOnPayout,
} from "./clawback-recovery";
import {
  orgClawbackNetOfTds,
  postPayoutClawback,
} from "@/lib/payments/operations/reversal-engine";
import { AUDIT_ACTIONS } from "@/lib/enterprise/audit-actions";
import type { RunDeadline } from "@/lib/cron/run-deadline";
import {
  ORG_PAYOUT_ACCOUNT_ALLOWED_FROM,
  PAYOUT_ALLOWED_FROM,
} from "@/lib/enterprise/transitions";
import {
  VISIBILITY_ROLES,
  notifyOrgPayoutCompleted,
  notifyOrgPayoutFailed,
} from "@/lib/novu/org-workflows";
import { formatNotificationMoney } from "@/lib/novu/humanize";
import { tdsSectionLabel } from "@/lib/labels/org-labels";
import { attemptTrigger, type StagedTrigger } from "@/lib/novu";
import { sendOrgPayoutFailedEmail } from "@/lib/email";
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
  payoutNoticeReason,
} from "@/lib/dashboard/earnings-state";
import {
  failedForPracticeMoney,
  PRACTICE_PAYOUT_WORDS,
  orgWentToEarlierAccount,
} from "@/lib/dashboard/payout-failure-words";
import { sumPaise } from "@/lib/payments/utils/money";
import { moneyHeldPayouts } from "./held-payouts";
import { awaitsPersonsAnswer, lockEarningsForSend } from "./person-answer-gate";
import { bearKeptPayAgain } from "./kept-pay";
import { followConfirmedPayout } from "@/lib/payments/operations/corrected-fault";
import { returnOrgShares } from "./returned-earnings";
import {
  buildPayoutCompletionPostings,
  buildPayoutReversalPostings,
  classifyGatewaySubmissionError,
  classifyPayoutStatusRead,
  decidePayoutSend,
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
  type PayoutParkCause,
  type PayoutSendChecks,
  type PayoutStatusRead,
  type StagedPayoutRetry,
  computeResidentPayoutTds,
  DISPUTE_GATED_PAYMENT_WHERE,
  PayoutMakerCheckerError,
  MEMBER_OVERAGE_GATED_PAYMENT_WHERE,
  REFUND_GATED_PAYMENT_WHERE,
  resolveCompletionTdsWindow,
  resolvePayoutMsmeDeadline,
} from "./shared-lifecycle";
import { dispatchWebhookEvent } from "@/lib/enterprise/outbound-webhooks/dispatch";
import { NO_MONEY_OWED_PAYMENT } from "@/scripts/earnings/release-earnings";
import {
  payablePaymentWhere,
  practicePaymentWhere,
} from "@/lib/payments/go-live";
import {
  recordGatewayPayoutStatus,
  recordStatusRead,
} from "./gateway-payout-status";
import { SETTLEMENT_CURRENCY } from "@/lib/payments/settlement-currency";

export class PayoutLockError extends Error {
  readonly code = "PAYOUT_LOCK_CONFLICT" as const;
  readonly httpStatus = 409;
  constructor(message?: string) {
    super(
      message ??
        "Another payout batch is being created for this organization. Please try again.",
    );
    this.name = "PayoutLockError";
  }
}

export class PayoutValidationError extends Error {
  readonly code = "PAYOUT_VALIDATION_FAILED" as const;
  constructor(
    message: string,
    public httpStatus = 409,
  ) {
    super(message);
    this.name = "PayoutValidationError";
  }
}

/**
 * Raised when an OrganizationPayout's withholding identity
 * (`amountPaise + tdsAmountPaise === netPayoutPaise`) or non-negative invariant
 * is violated when posting the ORG_PAYOUT journal.
 */
export class OrgPayoutWithholdingMismatchError extends Error {
  readonly code = "ORG_PAYOUT_WITHHOLDING_MISMATCH" as const;
  constructor(
    readonly payoutId: string,
    readonly organizationId: string,
    readonly netPayoutPaise: number,
    readonly amountPaise: number,
    readonly tdsAmountPaise: number,
  ) {
    super(
      `Org payout ${payoutId} withholding identity violated: amountPaise ${amountPaise} + tdsAmountPaise ${tdsAmountPaise} !== netPayoutPaise ${netPayoutPaise}`,
    );
    this.name = "OrgPayoutWithholdingMismatchError";
  }
}

/** `amountPaise + tdsAmountPaise + recoveredPaise === netPayoutPaise`, recovery being the netted clawback. */
function assertOrgPayoutWithholdingIdentity(
  payout: {
    id: string;
    organizationId: string;
    netPayoutPaise: number;
    amountPaise: number;
    tdsAmountPaise: number | null;
  },
  recoveredPaise: number,
): void {
  const tds = payout.tdsAmountPaise ?? 0;
  const isNegative =
    payout.netPayoutPaise < 0 || payout.amountPaise < 0 || tds < 0;
  if (
    isNegative ||
    payout.amountPaise + tds + recoveredPaise !== payout.netPayoutPaise
  ) {
    throw new OrgPayoutWithholdingMismatchError(
      payout.id,
      payout.organizationId,
      payout.netPayoutPaise,
      payout.amountPaise,
      tds,
    );
  }
}

/** Reports a withholding-identity violation outside the transaction so PG_POOL_MAX=1 cannot deadlock. */
async function reportOrgPayoutWithholdingMismatch(
  err: OrgPayoutWithholdingMismatchError,
  op: string,
): Promise<void> {
  const context = {
    orgPayoutId: err.payoutId,
    organizationId: err.organizationId,
    netPayoutPaise: err.netPayoutPaise,
    amountPaise: err.amountPaise,
    tdsAmountPaise: err.tdsAmountPaise,
  };
  await recordSystemErrorSafe({
    organizationId: err.organizationId,
    category: "PAYOUT",
    summary: `${err.code} — org payout journal refused: amountPaise + tdsAmountPaise does not equal netPayoutPaise`,
    err,
    context,
  });
  reportSentryError(err, {
    subsystem: "payments",
    op,
    extra: context,
  });
}

interface OrgPayoutEligibility {
  eligible: boolean;
  readyAmount: number;
  earningsCount: number;
  payoutAccountStatus: string | null;
  reason?: string;
}

export interface OrgPayoutBatchResult {
  payoutId: string;
  amountPaise: number;
  earningsCount: number;
  periodStart: Date;
  periodEnd: Date;
  alreadyExisted?: boolean;
}

export interface CreateOrgPayoutBatchOptions {
  paymentGateway?: PaymentGateway;
  idempotencyKey?: string;
  notes?: string;
  actorOrgMembershipId?: string | null;
  createdBy?: string;
}

const PAYOUT_LOCK_TTL_MS = 60_000;

/** The longest an organisation payout transaction may run: the room a run has between its last start and its abort. */
const ORG_PAYOUT_TX_TIMEOUT_MS = 8_000;

/** A transaction timeout that ends by `deadlineAt`, never above the rail's own bound. */
function orgTxTimeout(deadlineAt?: number): number {
  if (deadlineAt === undefined) return ORG_PAYOUT_TX_TIMEOUT_MS;
  return Math.max(
    1_000,
    Math.min(ORG_PAYOUT_TX_TIMEOUT_MS, deadlineAt - Date.now()),
  );
}

/** The payments whose READY shares a batch may take: nothing owed back on them, and no practice money. */
const payableOrgPayment = () => ({
  ...NO_MONEY_OWED_PAYMENT,
  AND: [payablePaymentWhere()],
});

export async function getOrgPayoutEligibility(
  orgId: string,
): Promise<OrgPayoutEligibility> {
  const account = await prisma.organizationPayoutAccount.findUnique({
    where: { organizationId: orgId },
    select: { status: true, payoutsAllowedFromAt: true, payoutsFrozenAt: true },
  });

  if (!account) {
    return {
      eligible: false,
      readyAmount: 0,
      earningsCount: 0,
      payoutAccountStatus: null,
      reason: "No payout account configured",
    };
  }

  if (account.status !== "VERIFIED") {
    return {
      eligible: false,
      readyAmount: 0,
      earningsCount: 0,
      payoutAccountStatus: account.status,
      reason: `Payout account is ${account.status} — must be VERIFIED to receive funds`,
    };
  }

  const hold = payoutAccountHold(account);
  if (hold) {
    return {
      eligible: false,
      readyAmount: 0,
      earningsCount: 0,
      payoutAccountStatus: account.status,
      reason: hold,
    };
  }

  const ready = await prisma.organizationEarnings.aggregate({
    where: {
      organizationId: orgId,
      status: "READY",
      orgPayoutId: null,
      payment: payableOrgPayment(),
    },
    _sum: { orgSharePaise: true, refundedAmountPaise: true },
    _count: true,
  });

  const orgShareSum = sumPaise(ready._sum.orgSharePaise);
  const refundsSum = sumPaise(ready._sum.refundedAmountPaise);
  const readyAmount = orgShareSum - refundsSum;

  if (ready._count === 0 || readyAmount <= 0) {
    return {
      eligible: false,
      readyAmount: Math.max(0, readyAmount),
      earningsCount: ready._count,
      payoutAccountStatus: account.status,
      reason:
        ready._count === 0
          ? "No READY earnings to batch"
          : `Net payout would be ${readyAmount} paise after refunds — reconcile first`,
    };
  }

  return {
    eligible: true,
    readyAmount,
    earningsCount: ready._count,
    payoutAccountStatus: account.status,
  };
}

export async function createOrgPayoutBatch(
  orgId: string,
  periodStart: Date,
  periodEnd: Date,
  opts: CreateOrgPayoutBatchOptions = {},
): Promise<OrgPayoutBatchResult> {
  if (periodEnd.getTime() <= periodStart.getTime()) {
    throw new PayoutValidationError("periodEnd must be after periodStart", 400);
  }
  if (opts.paymentGateway && opts.paymentGateway !== "RAZORPAY") {
    throw new PayoutValidationError(
      `Organisation payouts disburse through RazorpayX only; ${opts.paymentGateway} cannot be used.`,
      400,
    );
  }

  if (opts.idempotencyKey) {
    const existing = await prisma.organizationPayout.findUnique({
      where: { idempotencyKey: opts.idempotencyKey },
      select: {
        id: true,
        amountPaise: true,
        periodStart: true,
        periodEnd: true,
        earnings: { select: { id: true } },
      },
    });
    if (existing) {
      return {
        payoutId: existing.id,
        amountPaise: existing.amountPaise,
        earningsCount: existing.earnings.length,
        periodStart: existing.periodStart,
        periodEnd: existing.periodEnd,
        alreadyExisted: true,
      };
    }
  }

  const lockKey = `org:${orgId}:payout-batch`;
  const token = await acquireLock(lockKey, PAYOUT_LOCK_TTL_MS);
  if (!token) {
    throw new PayoutLockError();
  }

  try {
    const result = await withSerializableRetry(
      () =>
        prisma.$transaction(
          async (tx) => {
            // Ordered against Stop: once a stop returns, no mint that has not committed can create a payout.
            if ((await readPayoutControlsForMint(tx)).payoutsStopped) {
              throw new PayoutCreationStoppedError();
            }
            const payoutAccount = await tx.organizationPayoutAccount.findUnique(
              {
                where: { organizationId: orgId },
              },
            );
            if (!payoutAccount) {
              throw new PayoutValidationError(
                "No payout account configured for this organization",
                409,
              );
            }
            if (payoutAccount.status !== "VERIFIED") {
              throw new PayoutValidationError(
                `Payout account is ${payoutAccount.status} — cannot create payouts until VERIFIED`,
                409,
              );
            }
            const hold = payoutAccountHold(payoutAccount);
            if (hold) {
              throw new PayoutValidationError(
                `${hold}: the payout account cannot receive payouts yet`,
                409,
              );
            }

            // An earning with money owed back on its payment stays READY for a later batch.
            const batchable = {
              organizationId: orgId,
              status: "READY",
              orgPayoutId: null,
              createdAt: { gte: periodStart, lt: periodEnd },
              payment: payableOrgPayment(),
            } satisfies Prisma.OrganizationEarningsWhereInput;
            const picked = await tx.organizationEarnings.findMany({
              where: batchable,
              select: { paymentId: true },
            });
            await lockPaymentsForMint(
              tx,
              picked.map((e) => e.paymentId),
            );

            const created = await tx.organizationPayout.create({
              data: {
                organizationId: orgId,
                amountPaise: 0,
                status: "PENDING",
                paymentGateway: "RAZORPAY",
                periodStart,
                periodEnd,
                grossRevenuePaise: 0,
                platformFeePaise: 0,
                refundsPaise: 0,
                netPayoutPaise: 0,
                createdBy: opts.createdBy ?? "SYSTEM_CRON",
                // Random v4, not newId(): an idempotency key.
                idempotencyKey:
                  opts.idempotencyKey ?? globalThis.crypto.randomUUID(),
                orgPayoutAccountId: payoutAccount.id,
              },
            });

            const claim = await tx.organizationEarnings.updateMany({
              where: batchable,
              data: { orgPayoutId: created.id },
            });
            if (claim.count === 0) {
              throw new PayoutValidationError(
                "No READY earnings in the requested window",
                409,
              );
            }

            const readyEarnings = await tx.organizationEarnings.findMany({
              where: { orgPayoutId: created.id },
              select: {
                id: true,
                grossAmountPaise: true,
                platformFeePaise: true,
                orgSharePaise: true,
                refundedAmountPaise: true,
              },
            });
            const first = readyEarnings[0];
            if (!first) {
              throw new PayoutValidationError(
                "No READY earnings in the requested window",
                409,
              );
            }
            const totals = readyEarnings.reduce(
              (acc, e) => {
                acc.gross += e.grossAmountPaise;
                acc.platformFeePaise += e.platformFeePaise;
                acc.orgShare += e.orgSharePaise;
                acc.refunds += e.refundedAmountPaise;
                return acc;
              },
              { gross: 0, platformFeePaise: 0, orgShare: 0, refunds: 0 },
            );
            const netPayout = totals.orgShare - totals.refunds;
            if (netPayout <= 0) {
              throw new PayoutValidationError(
                `Net payout would be ${netPayout} paise — refunds exceed earnings. Reconcile first.`,
                409,
              );
            }

            const orgForCompliance = await tx.organization.findUnique({
              where: { id: orgId },
              select: {
                taxInfo: { select: { panEncrypted: true } },
                msmeInfo: {
                  select: {
                    msmeStatus: true,
                    msmeWrittenAgreementOnFile: true,
                  },
                },
              },
            });
            const resolvedRate = await resolveEffectiveTdsRate(
              tx,
              null,
              new Date(),
            );
            const tds = computeResidentPayoutTds(
              netPayout,
              !!orgForCompliance?.taxInfo?.panEncrypted,
              resolvedRate,
            );
            const recoveredPaise = await recoverClawbackOnPayout(tx, {
              payee: { rail: "ORG", organizationId: orgId },
              payoutId: created.id,
              recoverablePaise: recoverablePaise(
                netPayout - tds.tdsAmountPaise,
                PAYOUT_CONSTANTS.MINIMUM_PAYOUT_AMOUNT,
                0,
              ),
            });
            const amountAfterTds =
              netPayout - tds.tdsAmountPaise - recoveredPaise;
            const tdsRateBps = tds.rateAppliedBps;
            const mustPayByAt = resolvePayoutMsmeDeadline(
              orgForCompliance?.msmeInfo?.msmeStatus,
              orgForCompliance?.msmeInfo?.msmeWrittenAgreementOnFile,
            );

            await tx.organizationPayout.update({
              where: { id: created.id },
              data: {
                amountPaise: amountAfterTds,
                grossRevenuePaise: totals.gross,
                platformFeePaise: totals.platformFeePaise,
                refundsPaise: totals.refunds,
                netPayoutPaise: netPayout,
                tdsSectionApplied: tds.tdsSection,
                tdsAmountPaise: tds.tdsAmountPaise,
                tdsRateAppliedBps: tdsRateBps,
                tdsFinancialYear: getIndianFinancialYear(),
                mustPayByAt,
              },
            });

            // Stage claimed earnings as BATCHED; PAID transition occurs only at markOrgPayoutCompleted.
            await tx.organizationEarnings.updateMany({
              where: { orgPayoutId: created.id, status: "READY" },
              data: { status: "BATCHED" },
            });

            await tx.orgAuditLog.create({
              data: {
                organizationId: orgId,
                actorOrgMembershipId: opts.actorOrgMembershipId ?? null,
                category: "PAYOUT",
                action: AUDIT_ACTIONS.PAYOUT.PAYOUT_INITIATED,
                description: `Payout batch created: ${readyEarnings.length} ${readyEarnings.length === 1 ? "earning" : "earnings"}, ${formatNotificationMoney(amountAfterTds, SETTLEMENT_CURRENCY)} after ${formatNotificationMoney(tds.tdsAmountPaise, SETTLEMENT_CURRENCY)} TDS under ${tdsSectionLabel(tds.tdsSection)}`,
                details: {
                  payoutId: created.id,
                  earningsCount: readyEarnings.length,
                  netPayoutPaise: netPayout,
                  amountAfterTdsPaise: amountAfterTds,
                  grossPaise: totals.gross,
                  platformFeePaise: totals.platformFeePaise,
                  refundsPaise: totals.refunds,
                  tdsSection: tds.tdsSection,
                  tdsRate: tds.tdsRate,
                  tdsRateBps,
                  tdsAmountPaise: tds.tdsAmountPaise,
                  clawbackRecoveredPaise: recoveredPaise,
                  tdsFallback: tds.fallbackApplied,
                  tdsReason: tds.reason,
                  idempotencyKey: created.idempotencyKey,
                },
              },
            });

            return {
              payoutId: created.id,
              amountPaise: amountAfterTds,
              earningsCount: readyEarnings.length,
              periodStart,
              periodEnd,
            };
          },
          {
            isolationLevel: Prisma.TransactionIsolationLevel.Serializable,
            timeout: ORG_PAYOUT_TX_TIMEOUT_MS,
          },
        ),
      1,
    );

    return result;
  } catch (err) {
    if (
      err instanceof Prisma.PrismaClientKnownRequestError &&
      err.code === "P2002" &&
      opts.idempotencyKey
    ) {
      const existing = await prisma.organizationPayout.findUnique({
        where: { idempotencyKey: opts.idempotencyKey },
        select: {
          id: true,
          amountPaise: true,
          periodStart: true,
          periodEnd: true,
          earnings: { select: { id: true } },
        },
      });
      if (existing) {
        reportSentryError(err, { subsystem: "payments", expected: true });
        return {
          payoutId: existing.id,
          amountPaise: existing.amountPaise,
          earningsCount: existing.earnings.length,
          periodStart: existing.periodStart,
          periodEnd: existing.periodEnd,
          alreadyExisted: true,
        };
      }
    }
    // Callers report: the route per request, the scheduled batch once per run.
    throw err;
  } finally {
    await releaseLock(lockKey, token);
  }
}

/**
 * A Familiarise admin's co-approval of a payout the org has already approved:
 * PENDING with `platformApprovalRequiredAt` → APPROVED. The approver is never the
 * organisation's approver nor a creator who is a member of the organisation; the
 * admin who started the batch from the back office may approve it.
 */
export async function approveOrgPayout(
  payoutId: string,
  platformUserId: string,
  db: PrismaLike = prisma,
): Promise<{ organizationId: string; amountPaise: number }> {
  const existing = await db.organizationPayout.findUnique({
    where: { id: payoutId },
    select: {
      status: true,
      createdBy: true,
      orgApprovedBy: true,
      organizationId: true,
      amountPaise: true,
      platformApprovalRequiredAt: true,
    },
  });
  if (!existing) {
    throw new PayoutValidationError(`Payout ${payoutId} not found`, 404);
  }
  if (existing.status !== "PENDING") {
    throw new PayoutValidationError(
      `Payout cannot be approved from status: ${existing.status}`,
      409,
    );
  }
  if (!existing.platformApprovalRequiredAt) {
    throw new PayoutValidationError(
      "The organisation has not approved this payout yet, or it does not need a platform approval.",
      409,
    );
  }
  if (
    platformUserId === existing.orgApprovedBy ||
    (platformUserId === existing.createdBy &&
      (await db.orgMembership.findFirst({
        where: {
          organizationId: existing.organizationId,
          userId: platformUserId,
        },
        select: { id: true },
      })))
  ) {
    throw new PayoutMakerCheckerError(
      "You approved this payout for the organisation, or created it as one of its members, so you cannot also approve it for Familiarise.",
    );
  }

  const approved = await db.organizationPayout.updateMany({
    where: {
      id: payoutId,
      status: { in: PAYOUT_ALLOWED_FROM.APPROVED },
      platformApprovalRequiredAt: { not: null },
    },
    data: {
      status: "APPROVED",
      approvedAt: new Date(),
      approvedBy: platformUserId,
    },
  });
  if (approved.count === 0) {
    throw new PayoutValidationError(
      "Another decision on this payout landed first — reload the list.",
      409,
    );
  }
  return {
    organizationId: existing.organizationId,
    amountPaise: existing.amountPaise,
  };
}

async function readOrgPayoutCurrentStatus(
  tx: Tx,
  payoutId: string,
): Promise<PayoutStatus> {
  const current = await tx.organizationPayout.findUnique({
    where: { id: payoutId },
    select: { status: true },
  });
  if (!current) {
    throw new PayoutValidationError(`Payout ${payoutId} not found`, 404);
  }
  return current.status;
}

export interface OrgPayoutProcessOutcome {
  status: PayoutStatus;
  submittedToGateway: boolean;
  claimed: boolean;
  /** Set when an account check failed the payout; processPendingOrgPayouts reports these once per run. */
  accountRefusal?: string;
  /** Set when the claimed payout failed because its earnings no longer cover it; reported once per run. */
  shortfall?: string;
  /** Set when money became owed after the claim: nothing was sent and the payout stays claimed. */
  heldAtSend?: string;
}

type OrgPayoutDestination = {
  fundAccountId: string;
  amountPaise: number;
};

type OrgPayoutClaimResult = {
  status: PayoutStatus;
  submittedToGateway: false;
  claimed: boolean;
  destination?: OrgPayoutDestination;
  refused?: { reason: string; failure: UnpaidOrgPayoutFailure };
  short?: { reason: string; failure: UnpaidOrgPayoutFailure };
};

/** The organisation rail's platform hold: an administrator's hold on the payout, or the stop switch. */
async function orgSendHeld(
  tx: Tx,
  row: { platformHeldAt: Date | null },
): Promise<boolean> {
  return (
    row.platformHeldAt !== null || (await readPayoutControls(tx)).payoutsStopped
  );
}

/** One payout, with its own balance read; a run reads the balance once and calls processOrgPayoutClaim. */
export async function processOrgPayout(
  payoutId: string,
): Promise<OrgPayoutProcessOutcome> {
  if (process.env.ENABLE_LIVE_PAYOUTS === "true") {
    const held = await holdOrgPayoutOnShortBalance(payoutId);
    if (held) return held;
  }
  return processOrgPayoutClaim(payoutId);
}

/**
 * Order: live-payouts flag; one Serializable transaction that hands a payout the
 * gateway already holds to reconciliation, runs the account checks (a refusal
 * fails it APPROVED→FAILED), the dispute and refund gates, the claim and the
 * shortfall; then a second one that reads the gate again and dates the first
 * submission (`authorizeOrgFirstSendTx`); the send follows its commit.
 */
async function processOrgPayoutClaim(
  payoutId: string,
  signal?: AbortSignal,
): Promise<OrgPayoutProcessOutcome> {
  const liveEnabled = process.env.ENABLE_LIVE_PAYOUTS === "true";

  const result = await withSerializableRetry(
    () =>
      prisma.$transaction(
        async (tx): Promise<OrgPayoutClaimResult> => {
          if (!liveEnabled) {
            const status = await readOrgPayoutCurrentStatus(tx, payoutId);
            return {
              status,
              submittedToGateway: false,
              claimed: false,
            };
          }

          const row = await readOrgPayoutDestinationRow(tx, payoutId);
          if (!isClaimableOrgPayout(row)) {
            return {
              status: row.status,
              submittedToGateway: false,
              claimed: false,
            };
          }

          // A payout the gateway already holds is reconciled by its id (the re-drive), never released or sent again.
          if (row.gatewayPayoutId) {
            const handed = await tx.organizationPayout.updateMany({
              where: {
                id: payoutId,
                status: { in: PAYOUT_ALLOWED_FROM.PROCESSING },
                platformHeldAt: null,
                gatewayPayoutId: { not: null },
              },
              data: { status: "PROCESSING" },
            });
            return {
              status:
                handed.count > 0
                  ? "PROCESSING"
                  : await readOrgPayoutCurrentStatus(tx, payoutId),
              submittedToGateway: false,
              claimed: handed.count > 0,
            };
          }

          // The account is read in the claim's own transaction, so a freeze, suspension or account change committed before it refuses the claim.
          // Nothing has been sent yet, so a changed account refuses the payout like any other check.
          let destination: OrgPayoutDestination | null = null;
          const verdict = await decidePayoutSend({
            livePayoutsEnabled: liveEnabled,
            platformHeld: () => orgSendHeld(tx, row),
            destination: async () => {
              const check = await orgPayoutAccountRefusal(tx, row);
              if (check.kind !== "ok") {
                return { kind: "refused", reason: check.reason };
              }
              destination = check.destination;
              return { kind: "ok" };
            },
            ...orgMoneyChecks(tx, { id: payoutId, ...row }),
          });
          if (
            verdict.kind === "fail" &&
            verdict.cause === "DESTINATION_REFUSED"
          ) {
            const failure = await failUnpaidOrgPayoutTx(
              tx,
              payoutId,
              verdict.reason,
              "FAILED",
              "APPROVED_UNSENT",
            );
            return {
              status: failure.status,
              submittedToGateway: false,
              claimed: false,
              ...(failure.wasNoOp
                ? {}
                : { refused: { reason: verdict.reason, failure } }),
            };
          }
          if (verdict.kind === "hold") {
            console.warn(
              `[OrgPayoutService] payout ${payoutId} blocked — ${verdict.reason}`,
            );
            return {
              status: row.status,
              submittedToGateway: false,
              claimed: false,
            };
          }

          // A platform hold parks the payout; release lets the next pass claim it.
          const claim = await tx.organizationPayout.updateMany({
            where: {
              id: payoutId,
              status: { in: PAYOUT_ALLOWED_FROM.PROCESSING },
              platformHeldAt: null,
            },
            data: { status: "PROCESSING" },
          });
          const claimedDestination = destination as OrgPayoutDestination | null;
          if (claim.count > 0 && claimedDestination) {
            await stampFirstSend(tx, payoutId, claimedDestination);
          }
          if (claim.count === 0) {
            const status = await readOrgPayoutCurrentStatus(tx, payoutId);
            console.log(
              `[OrgPayoutService] processOrgPayout no-op: payout ${payoutId} status=${status}`,
            );
            return {
              status,
              submittedToGateway: false,
              claimed: false,
            };
          }

          const payout = await tx.organizationPayout.findUniqueOrThrow({
            where: { id: payoutId },
            select: {
              id: true,
              organizationId: true,
              amountPaise: true,
              netPayoutPaise: true,
            },
          });

          if (verdict.kind === "fail") {
            // Claimed and nothing sent: the payout fails, its earnings return, and the organisation is told in this transaction.
            const failure = await failUnpaidOrgPayoutTx(
              tx,
              payoutId,
              verdict.reason,
              "FAILED",
              "PROCESSING_UNSENT",
            );
            return {
              status: "FAILED",
              submittedToGateway: false,
              claimed: true,
              short: { reason: verdict.reason, failure },
            };
          }

          await tx.orgAuditLog.create({
            data: {
              organizationId: payout.organizationId,
              actorOrgMembershipId: null,
              category: "PAYOUT",
              action: AUDIT_ACTIONS.PAYOUT.PAYOUT_PROCESSED,
              description: `Payout of ${formatNotificationMoney(payout.amountPaise, SETTLEMENT_CURRENCY)} is processing`,
              details: {
                payoutId,
                amountPaise: payout.amountPaise,
                currency: SETTLEMENT_CURRENCY,
                liveSubmissionEnabled: liveEnabled,
              },
            },
          });

          return {
            status: "PROCESSING",
            submittedToGateway: false,
            claimed: true,
            ...(destination ? { destination } : {}),
          };
        },
        {
          isolationLevel: Prisma.TransactionIsolationLevel.Serializable,
          timeout: ORG_PAYOUT_TX_TIMEOUT_MS,
        },
      ),
    1,
  );

  if (result.refused) {
    await deliverOrgPayoutFailureNotices(
      result.refused.failure,
      payoutId,
      "FAILED",
      result.refused.reason,
    );
    return {
      status: result.status,
      submittedToGateway: false,
      claimed: false,
      accountRefusal: result.refused.reason,
    };
  }

  if (result.short) {
    await deliverOrgPayoutFailureNotices(
      result.short.failure,
      payoutId,
      "FAILED",
      result.short.reason,
    );
    return {
      status: result.status,
      submittedToGateway: false,
      claimed: true,
      shortfall: result.short.reason,
    };
  }

  if (
    !result.destination ||
    !result.claimed ||
    result.status !== "PROCESSING"
  ) {
    return {
      status: result.status,
      submittedToGateway: result.submittedToGateway,
      claimed: result.claimed,
    };
  }

  let atSend: OrgPayoutSendDecision;
  try {
    atSend = await withSerializableRetry(() =>
      prisma.$transaction((tx) => authorizeOrgFirstSendTx(tx, payoutId), {
        isolationLevel: Prisma.TransactionIsolationLevel.Serializable,
        timeout: ORG_PAYOUT_TX_TIMEOUT_MS,
      }),
    );
  } catch (err) {
    // A conflict that outlasts the retries dated and sent nothing: the payout stays claimed for the stuck-payout job.
    if (!isTransientTransactionAbort(err)) throw err;
    atSend = {
      kind: "held",
      reason: "the send's transaction kept conflicting",
    };
  }
  if (atSend.kind === "held") {
    // Nothing is sent. The payout stays claimed; the stuck-payout job sends it through the gate once the hold lifts.
    console.warn(
      `[OrgPayoutService] payout ${payoutId} held at the send — ${atSend.reason}`,
    );
    return {
      status: "PROCESSING",
      submittedToGateway: false,
      claimed: true,
      heldAtSend: atSend.reason,
    };
  }
  if (atSend.kind === "failed") {
    const { failure, reason } = atSend;
    await deliverOrgPayoutFailureNotices(failure, payoutId, "FAILED", reason);
    const which = atSend.shortfall
      ? { shortfall: reason }
      : { accountRefusal: reason };
    return {
      status: failure.status,
      submittedToGateway: false,
      claimed: true,
      ...(failure.wasNoOp ? {} : which),
    };
  }
  if (atSend.kind === "moved") {
    return { status: "PROCESSING", submittedToGateway: false, claimed: true };
  }
  let sendStartedAt: Date | null = null;
  try {
    const sdk = await loadPayoutSdk();
    // Unsent, a run that lost its lease leaves the claimed payout to the stuck-payout job.
    if (signal?.aborted) {
      return { status: "PROCESSING", submittedToGateway: false, claimed: true };
    }
    // The last step before the gateway: a stop or a hold committed since the dating leaves it to the stuck-payout job.
    const start = await sendStartOrConflict(() =>
      markOrgSendStarting(
        prisma,
        payoutId,
        { ...ORG_PROCESSING_UNSENT, ...NOT_PARKED },
        (tx) => orgDestinationPayable(tx, payoutId),
      ),
    );
    if (start.kind === "refused") {
      const reason = SEND_START_REASONS[start.why];
      console.warn(
        `[OrgPayoutService] payout ${payoutId} not sent — ${reason}`,
      );
      return {
        status: "PROCESSING",
        submittedToGateway: false,
        claimed: true,
        heldAtSend: reason,
      };
    }
    sendStartedAt = start.at;
    await submitOrgPayoutToGateway(
      sdk,
      payoutId,
      atSend.destination,
      undefined,
      signal,
    );
    return {
      status: "PROCESSING",
      submittedToGateway: true,
      claimed: true,
    };
  } catch (err) {
    // Refused just before the request, or the transport refused to start it after the lease was lost: nothing was
    // sent, and the claimed payout stays unsent for the stuck-payout job.
    if (
      err instanceof SendRefusedBeforeRequest ||
      (signal?.aborted && err === signal.reason)
    ) {
      if (sendStartedAt) {
        await prisma.organizationPayout.updateMany({
          where: { id: payoutId, ...ORG_PROCESSING_UNSENT, sendStartedAt },
          data: { sendStartedAt: null },
        });
      }
      return {
        status: "PROCESSING",
        submittedToGateway: false,
        claimed: true,
        ...(err instanceof SendRefusedBeforeRequest
          ? { heldAtSend: err.message }
          : {}),
      };
    }
    const cls = classifyGatewaySubmissionError(err);
    if (cls === "PERMANENT_4XX") {
      reportSentryError(err, { subsystem: "payments", expected: true });
      const failed = await markPayoutFailedFromSubmission(
        payoutId,
        err instanceof Error ? err.message : String(err),
      );
      return {
        status: failed ? "FAILED" : "PROCESSING",
        submittedToGateway: true,
        claimed: true,
      };
    }
    throw err;
  }
}

/**
 * The payout's destination can still be paid, read again under its account row's share lock: the account passes
 * its refusals, is the fund account the claim recorded, and has not been written since the first submission's date.
 */
async function orgDestinationPayable(
  tx: Tx,
  payoutId: string,
): Promise<boolean> {
  const row = await readOrgPayoutDestinationRow(tx, payoutId);
  const check = await orgPayoutAccountRefusal(tx, row);
  return (
    check.kind === "ok" &&
    check.destination.fundAccountId === row.sentFundAccountId &&
    (row.tdsDeductedAt === null || check.accountUpdatedAt <= row.tdsDeductedAt)
  );
}

/** What the transaction that dates a payout's first submission decided. */
type OrgPayoutSendDecision =
  | { kind: "send"; destination: OrgPayoutDestination }
  /** Money became owed after the claim: nothing dated, nothing sent, the payout left claimed. */
  | { kind: "held"; reason: string }
  /** Failed unsent with its earnings returned, in the same transaction. */
  | {
      kind: "failed";
      reason: string;
      shortfall: boolean;
      failure: UnpaidOrgPayoutFailure;
    }
  | { kind: "moved" };

/** A first submission's send boundary: the gate, the payout account and the debit account are read in the
 *  transaction that writes the TDS date, and the send follows its commit. */
async function authorizeOrgFirstSendTx(
  tx: Tx,
  payoutId: string,
): Promise<OrgPayoutSendDecision> {
  const row = await readOrgPayoutDestinationRow(tx, payoutId);
  const picked: { destination?: OrgPayoutDestination } = {};
  const verdict = await decidePayoutSend({
    livePayoutsEnabled: process.env.ENABLE_LIVE_PAYOUTS === "true",
    platformHeld: () => orgSendHeld(tx, row),
    destination: async () => {
      const check = await orgPayoutAccountRefusal(tx, row);
      if (check.kind !== "ok") return { kind: "refused", reason: check.reason };
      // The send goes only where, and from the debit account under which, the claim recorded it would.
      if (check.destination.fundAccountId !== row.sentFundAccountId) {
        return {
          kind: "refused",
          reason:
            "PAYOUT_ACCOUNT_CHANGED: the fund account read at the send is not the one the claim recorded",
        };
      }
      // Held, not failed: the stuck-payout job parks it for a person under the debit-account doubt.
      if (row.debitAccountHash !== (debitAccountFingerprint() ?? null)) {
        return {
          kind: "changed",
          reason:
            "PAYOUT_DEBIT_ACCOUNT_CHANGED: the RazorpayX debit account configured at the send is not the one the claim recorded",
        };
      }
      picked.destination = check.destination;
      return { kind: "ok" };
    },
    ...orgMoneyChecks(tx, { id: payoutId, ...row }),
  });
  if (verdict.kind === "hold") return { kind: "held", reason: verdict.reason };
  if (verdict.kind === "fail" || !picked.destination) {
    const reason =
      verdict.kind === "fail"
        ? verdict.reason
        : "The payout account could not be read at the send";
    const failure = await failUnpaidOrgPayoutTx(
      tx,
      payoutId,
      reason,
      "FAILED",
      "PROCESSING_UNSENT",
    );
    return {
      kind: "failed",
      reason,
      shortfall:
        verdict.kind === "fail" && verdict.cause !== "DESTINATION_REFUSED",
      failure,
    };
  }
  await lockMemberOveragesForSend(tx, {
    organizationEarnings: { some: { orgPayoutId: payoutId } },
  });
  await lockEarningsForSend(tx, "org", payoutId);
  // The first submission's instant is the TDS deduction date; a payout parked or moved meanwhile is not sent.
  const dated = await tx.organizationPayout.updateMany({
    where: {
      id: payoutId,
      ...ORG_PROCESSING_UNSENT,
      ...NOT_PARKED,
      tdsDeductedAt: null,
    },
    data: { tdsDeductedAt: new Date() },
  });
  return dated.count === 0
    ? { kind: "moved" }
    : { kind: "send", destination: picked.destination };
}

/** A payout the claim could take; another is left to the claim, which decides it. */
function isClaimableOrgPayout(p: {
  status: PayoutStatus;
  platformHeldAt: Date | null;
}): boolean {
  return !p.platformHeldAt && PAYOUT_ALLOWED_FROM.PROCESSING.includes(p.status);
}

/** A single payout's balance read, before its claim; a short balance leaves it APPROVED, never PROCESSING with nothing sent. */
async function holdOrgPayoutOnShortBalance(
  payoutId: string,
): Promise<OrgPayoutProcessOutcome | null> {
  const payout = await prisma.organizationPayout.findUnique({
    where: { id: payoutId },
    select: { status: true, platformHeldAt: true, amountPaise: true },
  });
  // A missing or unclaimable row is decided by the claim transaction's own read.
  if (!payout || !isClaimableOrgPayout(payout)) return null;
  // Its gate fails it and sends nothing, so no balance is asked for.
  if ((await practiceOrgPayoutIds([payoutId])).has(payoutId)) return null;
  const preflight = await assertPayoutBalance(payout.amountPaise);
  if (preflight.ok) return null;
  console.warn(
    `[OrgPayoutService] Holding payout ${payoutId} — ${preflight.reason}`,
  );
  return { status: payout.status, submittedToGateway: false, claimed: false };
}

type OrgPayoutDestinationRow = {
  status: PayoutStatus;
  platformHeldAt: Date | null;
  gatewayPayoutId: string | null;
  organizationId: string;
  amountPaise: number;
  paymentGateway: PaymentGateway;
  createdAt: Date;
  netPayoutPaise: number;
  retryCount: number;
  sendStartedAt: Date | null;
  tdsDeductedAt: Date | null;
  debitAccountHash: string | null;
  sentFundAccountId: string | null;
  failureReason: string | null;
  needsReconciliationAt: Date | null;
  organization: { name: string };
  orgPayoutAccount: {
    status: string;
    razorpayFundAccountId: string | null;
    payoutsAllowedFromAt: Date | null;
    payoutsFrozenAt: Date | null;
    updatedAt: Date;
  } | null;
};

async function readOrgPayoutDestinationRow(
  db: PrismaLike,
  payoutId: string,
): Promise<OrgPayoutDestinationRow> {
  const payout = await db.organizationPayout.findUnique({
    where: { id: payoutId },
    select: {
      status: true,
      platformHeldAt: true,
      gatewayPayoutId: true,
      organizationId: true,
      amountPaise: true,
      paymentGateway: true,
      createdAt: true,
      netPayoutPaise: true,
      retryCount: true,
      sendStartedAt: true,
      tdsDeductedAt: true,
      debitAccountHash: true,
      sentFundAccountId: true,
      failureReason: true,
      needsReconciliationAt: true,
      organization: { select: { name: true } },
      orgPayoutAccount: {
        select: {
          status: true,
          razorpayFundAccountId: true,
          payoutsAllowedFromAt: true,
          payoutsFrozenAt: true,
          updatedAt: true,
        },
      },
    },
  });
  if (!payout) {
    throw new PayoutValidationError(`Payout ${payoutId} not found`, 404);
  }
  return payout;
}

/** The fund account a payout may be sent to, or the reason, naming the check, that it may not. */
async function orgPayoutAccountRefusal(
  db: PrismaLike,
  payout: OrgPayoutDestinationRow,
): Promise<
  | { kind: "refused"; reason: string }
  | { kind: "changed"; reason: string }
  | { kind: "ok"; destination: OrgPayoutDestination; accountUpdatedAt: Date }
> {
  const refused = (reason: string) => ({ kind: "refused" as const, reason });

  if (payout.paymentGateway !== "RAZORPAY") {
    return refused(
      `PAYOUT_GATEWAY_UNSUPPORTED: gateway ${payout.paymentGateway} has no payout rail; only RazorpayX disburses`,
    );
  }

  // Sent to the account snapshotted at mint; a pre-snapshot payout falls back
  // to the org's current account, which must also be out of cooling-off.
  const fallback = payout.orgPayoutAccount
    ? null
    : await db.organizationPayoutAccount.findUnique({
        where: { organizationId: payout.organizationId },
        select: {
          status: true,
          razorpayFundAccountId: true,
          payoutsAllowedFromAt: true,
          payoutsFrozenAt: true,
          updatedAt: true,
        },
      });
  const fallbackHold = fallback ? payoutAccountHold(fallback) : null;
  if (fallbackHold) {
    return refused(
      `PAYOUT_ACCOUNT_ON_HOLD: the organisation's current payout account is ${fallbackHold === "PAYOUT_ACCOUNT_FROZEN" ? "frozen" : "cooling off after a change"}`,
    );
  }
  const account = payout.orgPayoutAccount ?? fallback;
  const fundAccountId = account?.razorpayFundAccountId ?? null;
  if (!account || !fundAccountId) {
    return refused(
      "PAYOUT_ACCOUNT_NO_FUND_ACCOUNT: the payout account recorded at mint is missing or has no RazorpayX fund account",
    );
  }
  if (account.payoutsFrozenAt) {
    return refused(
      "PAYOUT_ACCOUNT_PAYOUTS_FROZEN: payouts are frozen on the payout account recorded at mint",
    );
  }
  if (account.status !== "VERIFIED") {
    return refused(
      `PAYOUT_ACCOUNT_NOT_VERIFIED: the payout account recorded at mint is ${account.status}`,
    );
  }
  // The org account row is edited in place, so a destination changed after mint is a different destination.
  const changedAt = payout.orgPayoutAccount
    ? payoutAccountChangedAt(account)
    : null;
  if (changedAt !== null && changedAt > payout.createdAt.getTime()) {
    return {
      kind: "changed",
      reason:
        "PAYOUT_ACCOUNT_CHANGED: the payout account changed after this payout was created; its earnings return to the next batch, which needs a fresh approval",
    };
  }
  return {
    kind: "ok",
    accountUpdatedAt: account.updatedAt,
    destination: {
      fundAccountId,
      amountPaise: payout.amountPaise,
    },
  };
}

/** Sends a claimed payout to the destination read just before it. */
/** The RazorpayX client, loaded before a send so nothing awaits between the last lease check and the request. */
async function loadPayoutSdk() {
  const { getRazorpayPayoutsService } = await import("./razorpay-payouts");
  return getRazorpayPayoutsService();
}

async function submitOrgPayoutToGateway(
  sdk: Awaited<ReturnType<typeof loadPayoutSdk>>,
  payoutId: string,
  destination: OrgPayoutDestination,
  deadlineAt?: number,
  signal?: AbortSignal,
): Promise<string> {
  const idempotencyKey = sdk.generateIdempotencyKey(payoutId);
  // The stop switch is read once more immediately before the request; stopped or unreadable sends nothing.
  const mode = sdk.determinePayoutMode(destination.amountPaise, "bank_account");

  const response = await sdk.createPayout({
    fundAccountId: destination.fundAccountId,
    amount: destination.amountPaise,
    currency: SETTLEMENT_CURRENCY,
    mode,
    purpose: "payout",
    referenceId: payoutId,
    narration: "Familiarise org payout",
    queueIfLowBalance: true,
    idempotencyKey,
    ...(deadlineAt === undefined ? {} : { deadlineAt }),
    signal,
    beforeSend: lastBrakeCheck(prisma, null),
  });

  await prisma.organizationPayout.update({
    where: { id: payoutId },
    data: {
      gatewayPayoutId: response.id,
      gatewayResponseRaw: response as unknown as Prisma.JsonObject,
    },
  });
  // The send stands whatever happens here; the next webhook or status read records the status.
  await recordGatewayPayoutStatus(
    prisma,
    { rail: "org", id: payoutId },
    response.status,
  ).catch((err: unknown) =>
    console.warn(
      `[OrgPayoutService] payout ${payoutId}: RazorpayX status ${response.status} not recorded`,
      err,
    ),
  );
  return response.id;
}

/** The money checks of the send gate over one organisation payout's batched earnings. */
function orgMoneyChecks(
  tx: PrismaLike,
  payout: { id: string; amountPaise: number; netPayoutPaise: number | null },
): Pick<
  PayoutSendChecks,
  | "practiceMoney"
  | "activeDispute"
  | "refundInFlightOrOwed"
  | "memberOverageUnpaid"
  | "shortfall"
> {
  const gated = async (payment: Prisma.PaymentWhereInput) =>
    (await tx.organizationEarnings.findFirst({
      where: { orgPayoutId: payout.id, payment },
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
      awaitsPersonsAnswer(tx, "org", payout.id),
    memberOverageUnpaid: () => gated(MEMBER_OVERAGE_GATED_PAYMENT_WHERE),
    shortfall: async () => {
      const owedAgg = await tx.organizationEarnings.aggregate({
        where: { orgPayoutId: payout.id },
        _sum: { orgSharePaise: true, refundedAmountPaise: true },
      });
      const owedPaise =
        sumPaise(owedAgg._sum.orgSharePaise) -
        sumPaise(owedAgg._sum.refundedAmountPaise);
      const expectedPaise = payout.netPayoutPaise ?? payout.amountPaise;
      return owedPaise < expectedPaise ? { owedPaise, expectedPaise } : null;
    },
  };
}

/** Records the debit account and the fund account the claim's send goes out under, once: a retry never overwrites them. */
async function stampFirstSend(
  tx: Tx,
  payoutId: string,
  destination: OrgPayoutDestination,
): Promise<void> {
  await tx.organizationPayout.updateMany({
    where: { id: payoutId, debitAccountHash: null, sentFundAccountId: null },
    data: {
      debitAccountHash: debitAccountFingerprint() ?? undefined,
      sentFundAccountId: destination.fundAccountId,
    },
  });
}

/** A payout nothing reached the gateway for: still PROCESSING, no gateway payout bound. */
const ORG_PROCESSING_UNSENT = {
  status: "PROCESSING",
  gatewayPayoutId: null,
} satisfies Prisma.OrganizationPayoutWhereInput;

/**
 * Parks a claimed payout that may have been sent: it stays PROCESSING with its
 * earnings linked and waits for a person. The pass that parks it marks the row,
 * records one finding and stages one notice to the organisation; a later pass
 * changes nothing.
 */
async function parkOrgPayoutTx(
  tx: Tx,
  payoutId: string,
  row: OrgPayoutDestinationRow,
  cause: PayoutParkCause,
  detail: string,
  from: Prisma.OrganizationPayoutWhereInput = ORG_PROCESSING_UNSENT,
): Promise<{
  kind: "parked" | "moved";
  cause?: PayoutParkCause;
  first: boolean;
  bells: StagedTrigger[];
}> {
  if (row.needsReconciliationAt) {
    return { kind: "parked", first: false, bells: [] };
  }
  // The mark is set by compare-and-set, so one pass parks the payout and tells the organisation.
  const marked = await tx.organizationPayout.updateMany({
    where: {
      id: payoutId,
      ...from,
      ...NOT_PARKED,
      retryCount: row.retryCount,
    },
    data: {
      needsReconciliationAt: new Date(),
      failureReason: parkedPayoutReason(cause, detail, row.failureReason),
    },
  });
  if (marked.count === 0) return { kind: "moved", first: false, bells: [] };
  await recordSystemEventSafe({
    db: tx,
    organizationId: row.organizationId,
    category: "PAYOUT",
    severity: "ERROR",
    message: `PAYOUT_NEEDS_RECONCILIATION: organisation payout ${payoutId} may have been sent and waits for an operator to resolve it (${cause})`,
    context: {
      payoutId,
      organizationId: row.organizationId,
      cause,
      detail,
      retryCount: row.retryCount,
    },
  });
  const bells = await notifyOrgPayoutFailed(
    row.organizationId,
    {
      orgName: row.organization.name,
      payoutId,
      amountPaise: row.amountPaise,
      netPayoutPaise: row.netPayoutPaise,
      tdsAmountPaise: 0,
      currency: SETTLEMENT_CURRENCY,
      reason: "",
      kind: "FAILED",
      delayed: true,
      dashboardUrl: `${getAppUrl()}/dashboard/organization/${row.organizationId}/payouts`,
    },
    { tx, entityRef: `orgPayout:${payoutId}:DELAYED` },
  );
  return { kind: "parked", cause, first: true, bells };
}

/**
 * Parks a PROCESSING payout for an operator on evidence a job holds: the
 * gateway does not know the id the row carries, or the debit account the
 * payout was first sent from is not the one configured now or was never recorded.
 * Marked once; "moved" when the row is no longer in the state the cause speaks of.
 */
export async function parkOrgPayoutForOperator(
  payoutId: string,
  cause:
    "UNKNOWN_GATEWAY_ID" | "DEBIT_ACCOUNT_CHANGED" | "DEBIT_ACCOUNT_UNVERIFIED",
  detail: string,
): Promise<"parked" | "already" | "moved"> {
  const out = await withSerializableRetry(() =>
    prisma.$transaction(
      async (tx) => {
        const row = await readOrgPayoutDestinationRow(tx, payoutId);
        // An unknown gateway id needs one to be unknown; a debit-account doubt parks with or without one.
        if (
          row.status !== "PROCESSING" ||
          (cause === "UNKNOWN_GATEWAY_ID" && !row.gatewayPayoutId)
        ) {
          return { kind: "moved" as const, first: false, bells: [] };
        }
        return parkOrgPayoutTx(tx, payoutId, row, cause, detail, {
          status: "PROCESSING",
          gatewayPayoutId: row.gatewayPayoutId,
        });
      },
      {
        isolationLevel: Prisma.TransactionIsolationLevel.Serializable,
        timeout: ORG_PAYOUT_TX_TIMEOUT_MS,
      },
    ),
  );
  await attemptStagedBells(out.bells, "FAILED");
  if (out.kind === "moved") return "moved";
  return out.first ? "parked" : "already";
}

/**
 * Sends a claimed organisation payout again, in place: the caller holds the
 * gateway's fresh "no payout under this reference". The row stays PROCESSING;
 * the send gate runs in the transaction that records the attempt by a
 * compare-and-set on `retryCount`; the body is the minted amount under the
 * payout's own key. No error from the re-send fails the row, and nothing here
 * fails or releases it: past the ceiling or the gateway's key window, or when
 * it can no longer be paid as minted, it is parked for a person. `deadlineAt`
 * is when the calling run must be done; the transaction and the gateway call
 * end by it.
 */
export async function retryStagedOrgPayout(
  payoutId: string,
  opts: { deadlineAt?: number; signal?: AbortSignal } = {},
): Promise<StagedPayoutRetry> {
  const livePayoutsEnabled = process.env.ENABLE_LIVE_PAYOUTS === "true";
  const moved = { kind: "moved" as const };
  const decision = await withSerializableRetry(
    () =>
      prisma.$transaction(
        async (tx) => {
          const row = await readOrgPayoutDestinationRow(tx, payoutId);
          if (row.status !== "PROCESSING" || row.gatewayPayoutId) return moved;
          const park = (cause: PayoutParkCause, detail: string) =>
            parkOrgPayoutTx(tx, payoutId, row, cause, detail);
          // Once parked, only a person moves it: no later pass reads the gate again.
          if (row.needsReconciliationAt) {
            return { kind: "parked" as const, first: false, bells: [] };
          }
          // A retry runs only under the debit account its first send recorded.
          const doubt = debitAccountDoubt(
            row.debitAccountHash,
            debitAccountFingerprint(),
          );
          if (doubt) return park(doubt.cause, doubt.detail);
          // Held at the send after its claim, it was never submitted: this send is its first, and dates its TDS.
          const firstSubmission = row.tdsDeductedAt === null;
          const parkCause = firstSubmission ? null : stagedRetryParkCause(row);
          if (parkCause) return park(parkCause.cause, parkCause.detail);
          let destination: OrgPayoutDestination | null = null;
          const verdict = await decidePayoutSend({
            livePayoutsEnabled,
            platformHeld: () => orgSendHeld(tx, row),
            destination: async () => {
              const check = await orgPayoutAccountRefusal(tx, row);
              if (check.kind !== "ok") return check;
              if (
                (row.tdsDeductedAt !== null &&
                  check.accountUpdatedAt > row.tdsDeductedAt) ||
                check.destination.fundAccountId !== row.sentFundAccountId
              ) {
                return {
                  kind: "changed",
                  reason:
                    "PAYOUT_ACCOUNT_CHANGED_SINCE_FIRST_SEND: the payout account was written after this payout was first submitted",
                };
              }
              destination = check.destination;
              return { kind: "ok" };
            },
            ...orgMoneyChecks(tx, { id: payoutId, ...row }),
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
            organizationEarnings: { some: { orgPayoutId: payoutId } },
          });
          await lockEarningsForSend(tx, "org", payoutId);
          const retryCount = row.retryCount;
          const attempt = await tx.organizationPayout.updateMany({
            where: {
              id: payoutId,
              ...ORG_PROCESSING_UNSENT,
              ...NOT_PARKED,
              retryCount,
              tdsDeductedAt: row.tdsDeductedAt,
            },
            data: {
              retryCount: { increment: 1 },
              ...(firstSubmission ? { tdsDeductedAt: new Date() } : {}),
            },
          });
          if (attempt.count === 0 || !destination) return moved;
          return {
            kind: "send" as const,
            destination,
            retryCount,
            sendStartedAt: row.sendStartedAt,
          };
        },
        {
          isolationLevel: Prisma.TransactionIsolationLevel.Serializable,
          timeout: orgTxTimeout(opts.deadlineAt),
        },
      ),
    1,
  );
  if (decision.kind === "parked") {
    if ("bells" in decision) await attemptStagedBells(decision.bells, "FAILED");
    return { kind: "parked", cause: decision.cause, first: decision.first };
  }
  if (decision.kind !== "send") {
    return decision.kind === "moved" ? moved : decision;
  }

  const thisAttempt = {
    ...ORG_PROCESSING_UNSENT,
    ...NOT_PARKED,
    retryCount: decision.retryCount + 1,
  } satisfies Prisma.OrganizationPayoutWhereInput;
  // An attempt that never started is handed back, so the payout stays retryable; an earlier send stays recorded.
  const handBack = () =>
    prisma.organizationPayout.updateMany({
      where: { id: payoutId, ...thisAttempt },
      data: {
        retryCount: decision.retryCount,
        sendStartedAt: decision.sendStartedAt,
      },
    });
  const start = await sendStartOrConflict(() =>
    markOrgSendStarting(prisma, payoutId, thisAttempt, (tx) =>
      orgDestinationPayable(tx, payoutId),
    ),
  );
  if (start.kind === "refused") {
    await handBack();
    return start.why === "MOVED"
      ? moved
      : {
          kind: "held",
          reason: SEND_START_REASONS[start.why],
          hold:
            start.why === "DESTINATION"
              ? "DESTINATION_CHANGED"
              : "PLATFORM_HOLD",
        };
  }

  try {
    const providerPayoutId = await submitOrgPayoutToGateway(
      await loadPayoutSdk(),
      payoutId,
      decision.destination,
      opts.deadlineAt,
      opts.signal,
    );
    return { kind: "sent", providerPayoutId };
  } catch (error) {
    // Stopped or unreadable just before the request: nothing was sent, so the attempt is handed back.
    if (error instanceof SendRefusedBeforeRequest) {
      await handBack();
      return { kind: "held", reason: error.message, hold: "PLATFORM_HOLD" };
    }
    // The transport refused to start the request after the lease was lost: nothing was sent, so the attempt is handed back.
    if (opts.signal?.aborted && error === opts.signal.reason) {
      await handBack();
      return { kind: "moved" };
    }
    const message = error instanceof Error ? error.message : String(error);
    await prisma.organizationPayout.updateMany({
      where: { id: payoutId, ...ORG_PROCESSING_UNSENT },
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

/**
 * An operator resolves a payout parked for a person, by compare-and-set on the
 * parked row. NOT_PAID fails it, returns its earnings to READY and tells the
 * organisation. PAID binds a gateway payout the gateway knows and that is this
 * payout (`assertGatewayPayoutIsOurs`), after which the status jobs and
 * webhooks settle it like any payout the gateway holds. Either outcome clears
 * the mark. A parked payout that carries a gateway id is resolved only while
 * the gateway still does not know that id.
 */
export async function resolveParkedOrgPayout(
  payoutId: string,
  resolution: ParkedPayoutResolution,
): Promise<{ status: PayoutStatus; amountPaise: number }> {
  const row = await prisma.organizationPayout.findUnique({
    where: { id: payoutId },
    select: {
      status: true,
      failureReason: true,
      gatewayPayoutId: true,
      amountPaise: true,
      needsReconciliationAt: true,
      sentFundAccountId: true,
      debitAccountHash: true,
    },
  });
  if (row?.status !== "PROCESSING" || !row.needsReconciliationAt) {
    throw new PayoutNotParkedError();
  }
  const {
    assertNoGatewayPayoutUnderReference,
    assertPayoutReadable,
    readGatewayPayoutFacts,
  } = await import("./payout-gateway-lookup");
  // RazorpayX is asked about this payout only under the debit account its first send recorded.
  assertPayoutReadable(row);
  // A parked payout that carries a gateway id is parked because the gateway did not know that id.
  if (
    row.gatewayPayoutId &&
    (await readGatewayPayoutFacts(row.gatewayPayoutId, row)).known
  ) {
    throw new ParkedPayoutGatewayCheckError(
      "GATEWAY_KNOWS_PAYOUT",
      "RazorpayX knows the payout id on this payout, so it settles by its status and not by hand.",
    );
  }
  // The compare-and-set takes only a marked row, with the gateway id it was read with, absent or not; either outcome clears the mark.
  const parkedRow = {
    status: "PROCESSING",
    gatewayPayoutId: row.gatewayPayoutId,
    needsReconciliationAt: { not: null },
  } satisfies Prisma.OrganizationPayoutWhereInput;
  const amountPaise = row.amountPaise;

  if (resolution.outcome === "NOT_PAID") {
    await assertNoGatewayPayoutUnderReference({ ...row, id: payoutId });
    const reason =
      `Operator confirmed not paid: ${resolution.reason} | ${row.failureReason}`.slice(
        0,
        500,
      );
    const result = await withSerializableRetry(() =>
      prisma.$transaction(
        (tx) =>
          failUnpaidOrgPayoutTx(tx, payoutId, reason, "FAILED", parkedRow),
        { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
      ),
    );
    if (result.wasNoOp) throw new PayoutNotParkedError();
    await deliverOrgPayoutFailureNotices(result, payoutId, "FAILED", reason);
    return { status: "FAILED", amountPaise };
  }

  // The cash an organisation payout sends is `amountPaise`.
  assertGatewayPayoutIsOurs(
    await readGatewayPayoutFacts(resolution.gatewayPayoutId, row),
    {
      payoutId,
      stagedAmountPaise: row.amountPaise,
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
          const onOtherRail = await tx.expertPayout.findFirst({
            where: { providerPayoutId: gatewayPayoutId },
            select: { id: true },
          });
          if (onOtherRail) throw new GatewayPayoutAlreadyBoundError();
          return tx.organizationPayout.updateMany({
            where: { id: payoutId, ...parkedRow },
            data: {
              gatewayPayoutId,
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
  return { status: "PROCESSING", amountPaise };
}

/** Fails a payout the gateway definitively refused at its first send; false when it was parked or moved meanwhile. */
async function markPayoutFailedFromSubmission(
  payoutId: string,
  reason: string,
): Promise<boolean> {
  return prisma.$transaction(async (tx) => {
    // A payout parked meanwhile is left to the operator.
    const claim = await tx.organizationPayout.updateMany({
      where: { id: payoutId, status: "PROCESSING", ...NOT_PARKED },
      data: {
        status: "FAILED",
        failureReason: reason.slice(0, 500),
        failedAt: new Date(),
      },
    });
    if (claim.count === 0) return false;

    await returnOrgShares(tx, payoutId);
    await releaseClawbackRecovery(tx, payoutId);

    await tx.orgAuditLog.create({
      data: {
        organizationId: (
          await tx.organizationPayout.findUniqueOrThrow({
            where: { id: payoutId },
            select: { organizationId: true },
          })
        ).organizationId,
        actorOrgMembershipId: null,
        category: "PAYOUT",
        action: AUDIT_ACTIONS.PAYOUT.PAYOUT_FAILED,
        description: "Payout submission rejected by the payment provider",
        details: { payoutId, reason: reason.slice(0, 500) },
      },
    });
    return true;
  });
}

export interface OrgProcessingResult {
  scanned: number;
  advanced: number;
  errors: string[];
}

/** Org payouts the processing pass may claim; a platform hold parks the row. */
export function pendingOrgPayoutWhere(): Prisma.OrganizationPayoutWhereInput {
  return {
    status: { in: PAYOUT_ALLOWED_FROM.PROCESSING },
    platformHeldAt: null,
  };
}

/** PROCESSING org payouts untouched long enough for the gateway re-drive; one parked with no gateway id waits for a person and is never looked up. */
function staleProcessingOrgPayoutWhere(
  staleBefore: Date,
): Prisma.OrganizationPayoutWhereInput {
  return {
    status: "PROCESSING",
    updatedAt: { lt: staleBefore },
    OR: [{ gatewayPayoutId: { not: null } }, NOT_PARKED],
  };
}

/** Which of these payouts hold practice money, so their send gate fails them. */
async function practiceOrgPayoutIds(
  ids: readonly string[],
): Promise<ReadonlySet<string>> {
  const practice = practicePaymentWhere();
  if (!practice || ids.length === 0) return new Set();
  const rows = await prisma.organizationPayout.findMany({
    where: { id: { in: [...ids] }, earnings: { some: { payment: practice } } },
    select: { id: true },
  });
  return new Set(rows.map((r) => r.id));
}

/** `limit` caps the claims plus failures per pass; an unclaimable row does not count, and what the pass claims stays within a total its balance read covers. */
export async function processPendingOrgPayouts(
  opts: {
    limit?: number;
    /** The run's lease; once it aborts no further claim starts. */
    signal?: AbortSignal;
  } = {},
): Promise<OrgProcessingResult> {
  const result: OrgProcessingResult = { scanned: 0, advanced: 0, errors: [] };

  const pending = await prisma.organizationPayout.findMany({
    where: pendingOrgPayoutWhere(),
    select: { id: true, amountPaise: true },
    // Least recently touched first, so a payout written just now queues behind every payout untouched since.
    orderBy: [{ updatedAt: "asc" }, { createdAt: "asc" }],
  });
  result.scanned = pending.length;

  // One that holds practice money is failed by its gate, whatever the balance: it asks for none and runs first.
  const practiceIds = await practiceOrgPayoutIds(pending.map((p) => p.id));
  const payable = pending.filter((p) => !practiceIds.has(p.id));

  // One balance read per run, for what this run can disburse, as on the expert rail; reported once. One the gate
  // would hold for money owed on a payment takes no share of it, so it never keeps those behind it waiting.
  const held = await moneyHeldPayouts(
    "org",
    payable.map((p) => p.id),
  );
  const slice = payable.filter((p) => !held.has(p.id)).slice(0, opts.limit);
  const checkedPaise = slice.reduce((s, p) => s + p.amountPaise, 0);
  const balance = await assertPayoutBalance(checkedPaise, { report: false });
  reportPayoutBalance(balance, { payoutIds: slice.map((p) => p.id) });
  if (!balance.ok) {
    console.warn(
      `[OrgPayoutService] Holding ${slice.length} approved payout(s) — ${balance.reason}`,
    );
  }

  // Account refusals and shortfalls are reported once per run; each payout keeps its own reason.
  const refusals = createRunFailureReporter("payments");
  // A held payout is passed, so it never blocks the ones behind it; the amounts claimed never pass a total the balance read covers.
  let claimedPaise = 0;
  let coveredPaise = checkedPaise;
  let started = 0;
  const run = [
    ...pending.filter((p) => practiceIds.has(p.id)),
    ...(balance.ok ? payable : []),
  ];
  for (const [index, p] of run.entries()) {
    if (opts.signal?.aborted) break;
    const practice = practiceIds.has(p.id);
    if (!practice && opts.limit !== undefined && started >= opts.limit) break;
    if (!practice && claimedPaise + p.amountPaise > coveredPaise) {
      // A row the check summed that was not claimed gives its share back: what the pass can still claim is
      // summed again and checked against the balance already read, with no new call.
      const left = opts.limit === undefined ? undefined : opts.limit - started;
      const wantedPaise =
        claimedPaise +
        run
          .slice(index)
          .filter((r) => !practiceIds.has(r.id))
          .slice(0, left)
          .reduce((s, r) => s + r.amountPaise, 0);
      if (
        typeof balance.balancePaise !== "number" ||
        wantedPaise > balance.balancePaise
      ) {
        continue;
      }
      coveredPaise = wantedPaise;
    }
    try {
      const out = await processOrgPayoutClaim(p.id, opts.signal);
      if (out.claimed || out.accountRefusal) {
        result.advanced++;
        if (!practice) started++;
      }
      if (out.claimed && !practice) claimedPaise += p.amountPaise;
      if (out.heldAtSend) {
        refusals.add(
          "org-payout.held-at-send",
          new Error(
            "Organisation payout held at the send boundary: money became owed after its claim",
          ),
          { payoutId: p.id, reason: out.heldAtSend },
          { expected: true },
        );
      }
      if (out.shortfall) {
        // Practice money is expected around the go-live moment; a shortfall is a fault.
        const forPractice = failedForPracticeMoney(out.shortfall);
        refusals.add(
          forPractice
            ? "org-payout.before-go-live"
            : "org-payout.shortfall-before-send",
          new Error(
            forPractice
              ? "Organisation payout failed before its send: it holds practice money"
              : "Organisation payout failed before its send: its earnings no longer cover it",
          ),
          { payoutId: p.id, reason: out.shortfall },
          forPractice ? { expected: true } : { level: "error" },
        );
      }
      if (out.accountRefusal) {
        refusals.add(
          "org-payout.account-refused",
          new Error(
            "Organisation payout failed before its send: its payout account check refused",
          ),
          { payoutId: p.id, reason: out.accountRefusal },
          { level: "warning" },
        );
      }
    } catch (err) {
      // The send may have left before the error, so its amount counts.
      if (!practice) {
        claimedPaise += p.amountPaise;
        started++;
      }
      refusals.add("org-payout.send-error", err, { payoutId: p.id });
      const message = err instanceof Error ? err.message : String(err);
      result.errors.push(`OrgPayout ${p.id}: ${message}`);
    }
  }
  refusals.flush();
  if (opts.signal?.aborted) return result;

  const redrive = await redriveStaleProcessingOrgPayouts(
    opts.limit,
    opts.signal,
  );
  result.scanned += redrive.scanned;
  result.advanced += redrive.advanced;
  result.errors.push(...redrive.errors);

  return result;
}

const ORG_PROCESSING_REDRIVE_AFTER_MS = 60 * 60 * 1000;

async function redriveSingleOrgPayoutRow(
  p: {
    id: string;
    gatewayPayoutId: string | null;
    debitAccountHash: string | null;
    updatedAt: Date;
  },
  result: OrgProcessingResult,
  held: RunFailureReporter,
): Promise<void> {
  const { findRazorpayPayoutByReference, getRazorpayPayoutStatus } =
    await import("./payout-gateway-lookup");
  let gatewayPayoutId = p.gatewayPayoutId;

  if (!gatewayPayoutId) {
    const lookup = await findRazorpayPayoutByReference(p);
    if (lookup.kind === "other_debit_account") {
      await parkOrgPayoutForOperator(p.id, lookup.cause, lookup.detail);
      return;
    }
    if (lookup.kind === "found") {
      gatewayPayoutId = lookup.providerPayoutId;
      // Bound only to a row still without one; another writer's bind stands and the next pass reads it.
      const bound = await prisma.organizationPayout.updateMany({
        where: { id: p.id, gatewayPayoutId: null },
        data: { gatewayPayoutId },
      });
      if (bound.count === 0) {
        // A different id now bound means two gateway payouts under one reference: reported, the row left as it is.
        const stored = await prisma.organizationPayout.findUnique({
          where: { id: p.id },
          select: { gatewayPayoutId: true },
        });
        if (
          stored?.gatewayPayoutId &&
          stored.gatewayPayoutId !== gatewayPayoutId
        ) {
          held.add(
            "org-payout.reference-bind-mismatch",
            new Error(
              "An organisation payout's reference finds a gateway payout other than the one bound",
            ),
            {
              payoutId: p.id,
              boundGatewayPayoutId: stored.gatewayPayoutId,
              foundGatewayPayoutId: gatewayPayoutId,
            },
            { level: "error" },
          );
        }
        return;
      }
    } else if (lookup.kind === "none") {
      // The re-drive only reconciles: the stuck-payout job retries this row in place, through the send gate.
      return;
    } else {
      result.errors.push(
        `OrgPayout ${p.id}: reference lookup ${lookup.kind}: ${lookup.detail}`,
      );
      return;
    }
  }

  const status = await getRazorpayPayoutStatus(gatewayPayoutId, p);
  if (status.kind === "other_debit_account") {
    await parkOrgPayoutForOperator(p.id, status.cause, status.detail);
    return;
  }
  await recordStatusRead({ rail: "org", id: p.id }, status, (err) =>
    held.add(
      "org-payout.gateway-status-unrecorded",
      err,
      { payoutId: p.id },
      {
        level: "warning",
      },
    ),
  );
  // A read that proves nothing holds the row: only the gateway's own terminal answer for this id moves it.
  const read = classifyPayoutStatusRead(status);
  if (read.kind === "HOLD") {
    result.errors.push(
      `OrgPayout redrive ${p.id}: status read ${read.why} (${read.detail})`,
    );
    held.add(
      "org-payout.status-read-held",
      new Error("An organisation payout's status read proved nothing; held"),
      {
        payoutId: p.id,
        gatewayPayoutId,
        why: read.why,
        detail: read.detail,
      },
      { level: "error" },
    );
    return;
  }
  const moved = await applyOrgGatewayStatus(p.id, read);
  if (moved) result.advanced++;
}

/** Settles a PROCESSING org payout from what a status read proves; true when the row moved. */
export async function applyOrgGatewayStatus(
  payoutId: string,
  read: PayoutStatusRead,
): Promise<boolean> {
  switch (read.kind) {
    case "COMPLETED":
      if (read.utr) {
        await prisma.organizationPayout.updateMany({
          where: { id: payoutId, gatewayUtr: null },
          data: { gatewayUtr: read.utr },
        });
      }
      await markOrgPayoutCompleted(payoutId);
      return true;
    case "FAILED":
      await markOrgPayoutFailed(
        payoutId,
        read.gatewayReason ||
          `Gateway reports the payout ${read.gatewayStatus}`,
      );
      return true;
    case "CANCELLED":
      await markOrgPayoutFailed(
        payoutId,
        "Gateway reports the payout cancelled",
      );
      return true;
    case "REVERSED":
      await markOrgPayoutReversed(
        payoutId,
        "Gateway reports the payout reversed",
      );
      return true;
    case "IN_FLIGHT":
    case "HOLD":
      return false;
  }
}

async function redriveStaleProcessingOrgPayouts(
  limit = 100,
  signal?: AbortSignal,
): Promise<OrgProcessingResult> {
  const result: OrgProcessingResult = { scanned: 0, advanced: 0, errors: [] };
  const staleBefore = new Date(Date.now() - ORG_PROCESSING_REDRIVE_AFTER_MS);
  const stale = await prisma.organizationPayout.findMany({
    where: staleProcessingOrgPayoutWhere(staleBefore),
    select: {
      id: true,
      gatewayPayoutId: true,
      debitAccountHash: true,
      updatedAt: true,
    },
    orderBy: { updatedAt: "asc" },
    take: limit,
  });
  result.scanned = stale.length;
  if (signal?.aborted) return result;

  // One report per run for the rows a read or an error left where they were.
  const held = createRunFailureReporter("payments");
  await Promise.all(
    stale.map(async (p) => {
      try {
        await redriveSingleOrgPayoutRow(p, result, held);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        held.add("org-payout.redrive-error", err, { payoutId: p.id });
        result.errors.push(`OrgPayout redrive ${p.id}: ${message}`);
      }
    }),
  );
  held.flush();

  return result;
}

type OrgPayoutCompletionShortfall = {
  organizationId: string;
  shortfallPaise: number;
  owedPaise: number;
  netPayoutPaise: number;
};

/** Read-only: what the batch's earnings owe less than the payout sent, or null. */
async function detectOrgPayoutCompletionShortfall(
  tx: Tx,
  payout: {
    id: string;
    organizationId: string;
    netPayoutPaise: number;
  },
  confirmedAfterFailure: boolean,
  /** What the platform pays of it itself: pay it left with the organisation, whose share a failure had reversed. */
  borneByPlatformPaise: number,
): Promise<OrgPayoutCompletionShortfall | null> {
  if (typeof tx.organizationEarnings?.findMany !== "function") {
    return null;
  }
  const batchEarnings = await tx.organizationEarnings.findMany({
    where: { orgPayoutId: payout.id },
    select: { orgSharePaise: true, refundedAmountPaise: true },
  });
  // With every released earning already paid elsewhere, all of a late-confirmed payout is owed back.
  if (
    !Array.isArray(batchEarnings) ||
    (batchEarnings.length === 0 && !confirmedAfterFailure)
  ) {
    return null;
  }
  const owedPaise = batchEarnings.reduce(
    (sum, e) => sum + (e.orgSharePaise - (e.refundedAmountPaise ?? 0)),
    0,
  );
  if (owedPaise + borneByPlatformPaise >= payout.netPayoutPaise) {
    return null;
  }
  return {
    organizationId: payout.organizationId,
    shortfallPaise: payout.netPayoutPaise - owedPaise - borneByPlatformPaise,
    owedPaise,
    netPayoutPaise: payout.netPayoutPaise,
  };
}

/** Claws the shortfall back net of its TDS; runs after the completion TDSRecord exists. */
async function accrueOrgPayoutCompletionShortfall(
  tx: Tx,
  payoutId: string,
  shortfall: OrgPayoutCompletionShortfall,
): Promise<void> {
  const clawbackPaise = await orgClawbackNetOfTds(tx, {
    orgPayoutId: payoutId,
    organizationId: shortfall.organizationId,
    grossPaise: shortfall.shortfallPaise,
    netPayoutPaise: shortfall.netPayoutPaise,
  });
  if (typeof tx.organizationPayout?.update === "function") {
    await tx.organizationPayout.update({
      where: { id: payoutId },
      data: {
        clawbackAmountPaise: { increment: clawbackPaise },
      },
    });
  } else {
    await tx.organizationPayout.updateMany({
      where: { id: payoutId },
      data: {
        clawbackAmountPaise: { increment: clawbackPaise },
      },
    });
  }
  await postPayoutClawback(tx, {
    refundId: `shortfall:${payoutId}`,
    payoutId,
    orgEarningsId: null,
    amountPaise: clawbackPaise,
    organizationId: shortfall.organizationId,
  });
}

async function recordOrgPayoutCompletionTdsInTx(
  tx: Tx,
  payout: {
    id: string;
    organizationId: string;
    netPayoutPaise: number;
    tdsSectionApplied: string | null;
    tdsDeductedAt?: Date | null;
  },
  orgTds: number,
  orgTdsRateBps: number,
  shortfallPaise = 0,
): Promise<void> {
  await tx.tDSRecord.deleteMany({
    where: { orgPayoutId: payout.id, isReversal: false },
  });

  const { financialYear, quarter, start, end } = resolveCompletionTdsWindow(
    payout.tdsDeductedAt ?? undefined,
  );
  const priorCompleted = await tx.organizationPayout.aggregate({
    where: {
      organizationId: payout.organizationId,
      status: "COMPLETED",
      // A prior payout counts toward the year its own TDS was deducted in.
      ...payoutsDeductedWithin(start, end),
      id: { not: payout.id },
    },
    _sum: { netPayoutPaise: true },
  });
  const cumulativeAmountCreditedPaise = Math.max(
    0,
    sumPaise(priorCompleted._sum.netPayoutPaise) +
      payout.netPayoutPaise -
      shortfallPaise,
  );

  await recordOrgTDSDeduction({
    organizationId: payout.organizationId,
    financialYear,
    tdsAmountPaise: orgTds,
    tdsRateBps: orgTdsRateBps,
    cumulativeAmountCreditedPaise,
    orgPayoutId: payout.id,
    quarter,
    tdsSection: payout.tdsSectionApplied ?? undefined,
    db: tx,
  });
}

async function reportOrgPayoutCompletionFollowups(
  payoutId: string,
  result: {
    shortfall: OrgPayoutCompletionShortfall | null;
    missingTdsRate: { organizationId: string; tdsAmountPaise: number } | null;
    notifyStaged: StagedTrigger[];
    notifyEmails: StagedRecipientEmail[];
    notify: {
      organizationId: string;
      orgName: string;
      amountPaise: number;
      netPayoutPaise: number;
      tdsAmountPaise: number;
      currency: string;
    } | null;
  },
): Promise<void> {
  if (result.shortfall && typeof recordSystemEventSafe === "function") {
    await recordSystemEventSafe({
      organizationId: result.shortfall.organizationId,
      category: "PAYOUT",
      severity: "WARN",
      message: `Org payout ${payoutId} completed with post-processing refund shortfall of ${result.shortfall.shortfallPaise} paise; recorded in clawbackAmountPaise`,
      context: {
        action: "ORG_PAYOUT_COMPLETION_EARNINGS_SHORTFALL",
        orgPayoutId: payoutId,
        organizationId: result.shortfall.organizationId,
        netPayoutPaise: result.shortfall.netPayoutPaise,
        owedPaise: result.shortfall.owedPaise,
        shortfallPaise: result.shortfall.shortfallPaise,
      },
    });
  }

  if (result.missingTdsRate) {
    const summary =
      "org payout completed with withheld TDS but no applied rate; TDSRecord not written";
    const context = {
      orgPayoutId: payoutId,
      organizationId: result.missingTdsRate.organizationId,
      tdsAmountPaise: result.missingTdsRate.tdsAmountPaise,
    };
    await recordSystemErrorSafe({
      organizationId: result.missingTdsRate.organizationId,
      category: "PAYOUT",
      summary: `ORG_PAYOUT_TDS_RATE_MISSING — ${summary}`,
      err: new Error(summary),
      context,
    });
    reportSentryMessage(summary, {
      subsystem: "payments",
      op: "markOrgPayoutCompleted",
      level: "warning",
      extra: context,
    });
  }

  if (result.notify) {
    const dashboardUrl = `${getAppUrl()}/dashboard/organization/${result.notify.organizationId}/payouts`;
    await Promise.allSettled([
      ...(result.notifyStaged.length > 0
        ? [attemptStagedBells(result.notifyStaged, "COMPLETED")]
        : [
            notifyOrgPayoutCompleted(result.notify.organizationId, {
              orgName: result.notify.orgName,
              payoutId,
              amountPaise: result.notify.amountPaise,
              netPayoutPaise: result.notify.netPayoutPaise,
              tdsAmountPaise: result.notify.tdsAmountPaise,
              currency: result.notify.currency,
              dashboardUrl,
            }),
          ]),
      attemptStagedEmails(
        result.notifyEmails,
        MONEY_EMAIL_TYPES.PAYOUT_STATUS,
        EMAIL_BUDGET_MS.WEBHOOK,
      ),
    ]);
  }
}

async function stageOrgPayoutEmailsInTx(
  tx: Tx,
  params: {
    organizationId: string;
    orgName: string;
    payoutId: string;
    status: "COMPLETED" | "FAILED" | "REVERSED";
    amountPaise: number;
    currency: string;
    tdsAmountPaise: number;
    reason?: string | null;
  },
): Promise<StagedRecipientEmail[]> {
  if (!tx.orgMembership || !tx.user || !tx.emailOutbox) {
    return [];
  }
  const members = await tx.orgMembership.findMany({
    where: {
      organizationId: params.organizationId,
      status: "ACTIVE",
      role: { in: VISIBILITY_ROLES },
    },
    select: { userId: true },
  });
  if (members.length === 0) return [];
  const withheldText =
    params.tdsAmountPaise > 0
      ? `${formatNotificationMoney(params.tdsAmountPaise, params.currency)} TDS withheld`
      : null;
  return stagePayoutStatusEmail(tx, {
    recipientUserIds: members.map((m) => m.userId),
    payoutId: params.payoutId,
    status: params.status,
    amountPaise: params.amountPaise,
    currency: params.currency,
    orgName: params.orgName,
    reason: params.reason,
    message: failedForPracticeMoney(params.reason)
      ? PRACTICE_PAYOUT_WORDS
      : undefined,
    withheldText,
    dashboardUrl: `${getAppUrl()}/dashboard/organization/${params.organizationId}/payouts`,
  });
}

/**
 * The gateway paid a payout we had already failed and released: it completes,
 * and the earnings still unpaid and the clawback it was sent net of return to it.
 * False when the payout is not FAILED.
 */
async function claimLocallyFailedOrgPayoutTx(
  tx: Tx,
  payoutId: string,
  settledAt: Date,
): Promise<boolean> {
  const claim = await tx.organizationPayout.updateMany({
    where: { id: payoutId, status: "FAILED" },
    data: { status: "COMPLETED", processedAt: settledAt },
  });
  if (claim.count === 0) return false;
  await tx.organizationEarnings.updateMany({
    where: {
      releasedFromPayoutId: payoutId,
      status: { in: ["READY", "PENDING"] },
      orgPayoutId: null,
    },
    data: { orgPayoutId: payoutId, status: "BATCHED" },
  });
  await retakeClawbackRecovery(tx, payoutId);
  return true;
}

/** One ERROR event for a payout the gateway confirmed after we had failed it, in the completion's transaction. */
async function recordOrgPayoutConfirmedAfterFailureInTx(
  tx: Tx,
  payoutId: string,
  organizationId: string,
  shortfallPaise: number,
): Promise<void> {
  await recordSystemEventSafe({
    db: tx,
    organizationId,
    category: "PAYOUT",
    severity: "ERROR",
    message: `PAYOUT_COMPLETED_AFTER_LOCAL_FAILED: gateway processed organisation payout ${payoutId} already marked FAILED; ${shortfallPaise}p of it is no longer covered by its earnings`,
    context: { payoutId, organizationId, shortfallPaise },
  });
}

/** The Sentry page for that event, after the commit. */
function reportOrgPayoutConfirmedAfterFailure(
  payoutId: string,
  organizationId: string,
  shortfallPaise: number,
): void {
  reportSentryMessage("PAYOUT_COMPLETED_AFTER_LOCAL_FAILED", {
    subsystem: "payments",
    level: "error",
    extra: { payoutId, organizationId, shortfallPaise },
  });
}

export async function markOrgPayoutCompleted(payoutId: string): Promise<{
  wasNoOp: boolean;
  status: PayoutStatus;
}> {
  const completion = withSerializableRetry(() =>
    prisma.$transaction(
      async (tx) => {
        const settledAt = new Date();
        const claim = await tx.organizationPayout.updateMany({
          where: { id: payoutId, status: "PROCESSING" },
          data: {
            status: "COMPLETED",
            processedAt: settledAt,
            needsReconciliationAt: null,
          },
        });
        const confirmedAfterFailure =
          claim.count === 0 &&
          (await claimLocallyFailedOrgPayoutTx(tx, payoutId, settledAt));
        if (claim.count === 0 && !confirmedAfterFailure) {
          const status = await readOrgPayoutCurrentStatus(tx, payoutId);
          console.log(
            `[OrgPayoutService] markOrgPayoutCompleted no-op: payout ${payoutId} status=${status}`,
          );
          return {
            wasNoOp: true,
            status,
            notifyStaged: [] as StagedTrigger[],
            notifyEmails: [] as StagedRecipientEmail[],
            notify: null,
            missingTdsRate: null,
            shortfall: null,
            confirmedAfterFailure: false,
          };
        }

        const payout = await tx.organizationPayout.findUniqueOrThrow({
          where: { id: payoutId },
          select: {
            id: true,
            organizationId: true,
            netPayoutPaise: true,
            amountPaise: true,
            tdsAmountPaise: true,
            tdsRateAppliedBps: true,
            tdsSectionApplied: true,
            tdsDeductedAt: true,
            gatewayUtr: true,
            organization: { select: { name: true } },
          },
        });

        await tx.organizationEarnings.updateMany({
          where: { orgPayoutId: payoutId, status: "BATCHED" },
          data: { status: "PAID" },
        });

        const completionShortfall = await detectOrgPayoutCompletionShortfall(
          tx,
          payout,
          confirmedAfterFailure,
          confirmedAfterFailure ? await bearKeptPayAgain(tx, payoutId) : 0,
        );
        // Written with the completion, so the operator event cannot be lost after the commit.
        if (confirmedAfterFailure) {
          await recordOrgPayoutConfirmedAfterFailureInTx(
            tx,
            payoutId,
            payout.organizationId,
            completionShortfall?.shortfallPaise ?? 0,
          );
        }

        await tx.orgAuditLog.create({
          data: {
            organizationId: payout.organizationId,
            actorOrgMembershipId: null,
            category: "PAYOUT",
            action: AUDIT_ACTIONS.PAYOUT.PAYOUT_COMPLETED,
            description: `Payout of ${formatNotificationMoney(payout.amountPaise, SETTLEMENT_CURRENCY)} completed`,
            details: {
              payoutId,
              netPayoutPaise: payout.netPayoutPaise,
              currency: SETTLEMENT_CURRENCY,
            },
          },
        });

        const orgTds = payout.tdsAmountPaise ?? 0;
        const recoveredPaise = await clawbackRecoveredPaise(tx, payoutId);
        assertOrgPayoutWithholdingIdentity(payout, recoveredPaise);
        if (payout.netPayoutPaise - recoveredPaise > 0) {
          await postLedgerTxn(tx, {
            idempotencyKey: `orgpayout:${payoutId}`,
            kind: "ORG_PAYOUT",
            payoutId,
            postings: buildPayoutCompletionPostings({
              payableAccount: {
                kind: "ORG_PAYABLE",
                organizationId: payout.organizationId,
              },
              grossPayablePaise: payout.netPayoutPaise - recoveredPaise,
              netCashPaise: payout.amountPaise,
              tdsPaise: orgTds,
            }),
          });
        }

        const orgTdsRateBps = payout.tdsRateAppliedBps;
        const hasOrgTdsRate = orgTdsRateBps !== null && orgTdsRateBps > 0;
        if (orgTds > 0 && hasOrgTdsRate) {
          await recordOrgPayoutCompletionTdsInTx(
            tx,
            payout,
            orgTds,
            orgTdsRateBps,
            completionShortfall?.shortfallPaise ?? 0,
          );
        }
        if (completionShortfall) {
          await accrueOrgPayoutCompletionShortfall(
            tx,
            payoutId,
            completionShortfall,
          );
        }
        if (confirmedAfterFailure) {
          await followConfirmedPayout(tx, { orgPayoutId: payoutId });
        }

        await dispatchWebhookEvent({
          prisma: tx,
          organizationId: payout.organizationId,
          eventType: "payout.completed",
          payload: {
            payoutId: payout.id,
            totalPaise: Number(payout.netPayoutPaise),
            currency: SETTLEMENT_CURRENCY,
            payoutReference: payout.gatewayUtr ?? null,
            settledAt: settledAt.toISOString(),
          },
        });

        const canStageBells =
          typeof tx.notificationOutbox?.upsert === "function" &&
          typeof tx.orgMembership?.findMany === "function";
        const notifyStaged = canStageBells
          ? await notifyOrgPayoutCompleted(
              payout.organizationId,
              {
                orgName: payout.organization.name,
                payoutId,
                amountPaise: payout.amountPaise,
                netPayoutPaise: payout.netPayoutPaise,
                tdsAmountPaise: orgTds,
                currency: SETTLEMENT_CURRENCY,
                dashboardUrl: `${getAppUrl()}/dashboard/organization/${payout.organizationId}/payouts`,
              },
              { tx, entityRef: `orgPayout:${payoutId}` },
            )
          : [];
        const notifyEmails = await stageOrgPayoutEmailsInTx(tx, {
          organizationId: payout.organizationId,
          orgName: payout.organization.name,
          payoutId,
          status: "COMPLETED",
          amountPaise: payout.amountPaise,
          currency: SETTLEMENT_CURRENCY,
          tdsAmountPaise: orgTds,
        });

        return {
          wasNoOp: false,
          status: "COMPLETED" as PayoutStatus,
          notifyStaged,
          notifyEmails,
          notify: {
            organizationId: payout.organizationId,
            orgName: payout.organization.name,
            amountPaise: payout.amountPaise,
            netPayoutPaise: payout.netPayoutPaise,
            tdsAmountPaise: orgTds,
            currency: SETTLEMENT_CURRENCY,
          },
          missingTdsRate:
            orgTds > 0 && !hasOrgTdsRate
              ? {
                  organizationId: payout.organizationId,
                  tdsAmountPaise: orgTds,
                }
              : null,
          shortfall: completionShortfall,
          confirmedAfterFailure,
        };
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
    ),
  );

  const result = await completion.catch(async (err: unknown) => {
    if (err instanceof OrgPayoutWithholdingMismatchError) {
      await reportOrgPayoutWithholdingMismatch(err, "markOrgPayoutCompleted");
    }
    throw err;
  });

  await reportOrgPayoutCompletionFollowups(payoutId, result);
  if (result.confirmedAfterFailure && result.notify) {
    reportOrgPayoutConfirmedAfterFailure(
      payoutId,
      result.notify.organizationId,
      result.shortfall?.shortfallPaise ?? 0,
    );
  }

  return { wasNoOp: result.wasNoOp, status: result.status };
}

async function emailOrgPayoutFailed(
  payoutId: string,
  kind: "FAILED" | "REVERSED",
  reason: string,
  notify: {
    organizationId: string;
    orgName: string;
    amountPaise: number | bigint;
    tdsAmountPaise: number | bigint | null;
    currency: string;
  },
): Promise<void> {
  try {
    const { rosterForOrg, VISIBILITY_ROLES } =
      await import("@/lib/novu/org-workflows");
    const { formatNotificationMoney } = await import("@/lib/novu/humanize");
    const roster = await rosterForOrg(notify.organizationId, VISIBILITY_ROLES);
    const withheldPaise = Number(notify.tdsAmountPaise ?? 0);
    await sendOrgPayoutFailedEmail({
      recipientUserIds: roster,
      kind,
      orgName: notify.orgName,
      payoutId,
      amountPaise: notify.amountPaise,
      currency: notify.currency,
      reason: reason.slice(0, 200),
      withheldText:
        withheldPaise > 0
          ? formatNotificationMoney(withheldPaise, notify.currency)
          : undefined,
      dashboardUrl: `${getAppUrl()}/dashboard/organization/${notify.organizationId}/payouts`,
    });
  } catch (e) {
    reportSentryError(e, { subsystem: "payments" });
    console.error(`[org-payout] ${kind} email failed:`, e);
  }
}

/**
 * Returns an unpaid organisation payout's earnings to READY, drops its TDS rows,
 * records the outcome and stages the notices, inside the caller's transaction.
 */
async function settleUnpaidOrgPayoutTx(
  tx: Tx,
  {
    payoutId,
    kind,
    reason,
    reversedFrom,
  }: {
    payoutId: string;
    kind: "FAILED" | "REVERSED";
    reason: string;
    reversedFrom?: "COMPLETED" | "PROCESSING";
  },
) {
  await returnOrgShares(tx, payoutId);

  await tx.tDSRecord.deleteMany({
    where: { orgPayoutId: payoutId, isReversal: false },
  });
  await releaseClawbackRecovery(tx, payoutId);

  const payout = await tx.organizationPayout.findUniqueOrThrow({
    where: { id: payoutId },
    select: {
      id: true,
      organizationId: true,
      netPayoutPaise: true,
      organization: { select: { name: true } },
    },
  });

  await recordOrgPayoutFailureOutcome(tx, {
    organizationId: payout.organizationId,
    payoutId,
    kind,
    reversedFrom,
    reason,
  });

  const notifyStaged = await notifyOrgPayoutFailed(
    payout.organizationId,
    {
      orgName: payout.organization.name,
      payoutId,
      amountPaise: payout.netPayoutPaise,
      netPayoutPaise: payout.netPayoutPaise,
      tdsAmountPaise: 0,
      currency: SETTLEMENT_CURRENCY,
      reason: reason.slice(0, 200),
      kind,
      dashboardUrl: `${getAppUrl()}/dashboard/organization/${payout.organizationId}/payouts`,
    },
    { tx, entityRef: `orgPayout:${payoutId}` },
  );
  const notifyEmails = await stageOrgPayoutEmailsInTx(tx, {
    organizationId: payout.organizationId,
    orgName: payout.organization.name,
    payoutId,
    status: kind,
    amountPaise: payout.netPayoutPaise,
    currency: SETTLEMENT_CURRENCY,
    tdsAmountPaise: 0,
    reason: reason.slice(0, 200),
  });

  return {
    wasNoOp: false,
    status: kind as PayoutStatus,
    notifyStaged,
    notifyEmails,
    notify: {
      organizationId: payout.organizationId,
      orgName: payout.organization.name,
      amountPaise: payout.netPayoutPaise,
      netPayoutPaise: payout.netPayoutPaise,
      tdsAmountPaise: 0,
      currency: SETTLEMENT_CURRENCY,
    },
  };
}

/** Audit row plus outbound webhook for a payout that failed or was reversed; the audit text never carries the gateway's words. */
async function recordOrgPayoutFailureOutcome(
  tx: Tx,
  p: {
    organizationId: string;
    payoutId: string;
    kind: "FAILED" | "REVERSED";
    reversedFrom?: "COMPLETED" | "PROCESSING";
    reason: string;
  },
): Promise<void> {
  const reversed = p.kind === "REVERSED";
  const when =
    p.reversedFrom === "COMPLETED"
      ? " after completion"
      : p.reversedFrom === "PROCESSING"
        ? " before completion"
        : "";
  await tx.orgAuditLog.create({
    data: {
      organizationId: p.organizationId,
      actorOrgMembershipId: null,
      category: "PAYOUT",
      action: reversed
        ? AUDIT_ACTIONS.PAYOUT.PAYOUT_REVERSED
        : AUDIT_ACTIONS.PAYOUT.PAYOUT_FAILED,
      description: reversed
        ? `Payout reversed${when}.`
        : `Payout failed: ${payoutNoticeReason("FAILED", p.reason)}`,
      details: {
        payoutId: p.payoutId,
        kind: p.kind,
        ...(p.reversedFrom ? { reversedFrom: p.reversedFrom } : {}),
        reason: p.reason.slice(0, 500),
      },
    },
  });
  await dispatchWebhookEvent({
    prisma: tx,
    organizationId: p.organizationId,
    eventType: "payout.failed",
    payload: {
      payoutId: p.payoutId,
      reason: p.reason || (reversed ? "PAYOUT_REVERSED" : "PAYOUT_FAILED"),
      lastError: p.reason || null,
    },
  });
}

type UnpaidOrgPayoutFailure =
  | Awaited<ReturnType<typeof settleUnpaidOrgPayoutTx>>
  | {
      wasNoOp: true;
      status: PayoutStatus;
      notifyStaged: StagedTrigger[];
      notifyEmails: StagedRecipientEmail[];
      notify: null;
    };

/** The payout a failure may claim: PROCESSING for a gateway outcome, parked or not; the _UNSENT forms are our own judgement, only while no gateway payout is bound and no person is waiting on it. */
const UNPAID_FAILURE_FROM = {
  PROCESSING: { status: "PROCESSING" },
  PROCESSING_UNSENT: {
    status: "PROCESSING",
    gatewayPayoutId: null,
    ...NOT_PARKED,
  },
  APPROVED_UNSENT: {
    status: "APPROVED",
    platformHeldAt: null,
    gatewayPayoutId: null,
  },
} satisfies Record<string, Prisma.OrganizationPayoutWhereInput>;

/** Fails an unpaid payout and returns its earnings inside the caller's transaction; a lost CAS is a no-op. */
async function failUnpaidOrgPayoutTx(
  tx: Tx,
  payoutId: string,
  reason: string,
  kind: "FAILED" | "REVERSED",
  from: keyof typeof UNPAID_FAILURE_FROM | Prisma.OrganizationPayoutWhereInput,
): Promise<UnpaidOrgPayoutFailure> {
  const claim = await tx.organizationPayout.updateMany({
    where: {
      id: payoutId,
      ...(typeof from === "string" ? UNPAID_FAILURE_FROM[from] : from),
    },
    data: {
      status: "FAILED",
      failureReason: reason.slice(0, 500),
      failedAt: new Date(),
      needsReconciliationAt: null,
    },
  });
  if (claim.count === 0) {
    const current = await tx.organizationPayout.findUnique({
      where: { id: payoutId },
      select: { status: true },
    });
    if (!current) {
      throw new PayoutValidationError(`Payout ${payoutId} not found`, 404);
    }
    console.log(
      `[OrgPayoutService] failUnpaidOrgPayoutTx no-op: payout ${payoutId} status=${current.status}`,
    );
    return {
      wasNoOp: true,
      status: current.status,
      notifyStaged: [],
      notifyEmails: [],
      notify: null,
    };
  }
  return settleUnpaidOrgPayoutTx(tx, { payoutId, kind, reason });
}

/** After commit: the failed-payout bell and email staged by failUnpaidOrgPayoutTx. */
async function deliverOrgPayoutFailureNotices(
  result: UnpaidOrgPayoutFailure,
  payoutId: string,
  kind: "FAILED" | "REVERSED",
  reason: string,
): Promise<void> {
  await Promise.allSettled([
    attemptStagedBells(result.notifyStaged, kind),
    ...(result.notifyEmails.length > 0
      ? [
          attemptStagedEmails(
            result.notifyEmails,
            MONEY_EMAIL_TYPES.PAYOUT_STATUS,
            EMAIL_BUDGET_MS.WEBHOOK,
          ),
        ]
      : result.notify
        ? [emailOrgPayoutFailed(payoutId, kind, reason, result.notify)]
        : []),
  ]);
}

async function markOrgPayoutFailedInternal(
  payoutId: string,
  reason: string,
  kind: "FAILED" | "REVERSED",
): Promise<{ wasNoOp: boolean; status: PayoutStatus }> {
  const result = await withSerializableRetry(() =>
    prisma.$transaction(
      (tx) => failUnpaidOrgPayoutTx(tx, payoutId, reason, kind, "PROCESSING"),
      { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
    ),
  );
  await deliverOrgPayoutFailureNotices(result, payoutId, kind, reason);
  return { wasNoOp: result.wasNoOp, status: result.status };
}

async function attemptStagedBells(
  staged: StagedTrigger[],
  site: "COMPLETED" | "FAILED" | "REVERSED",
): Promise<void> {
  try {
    for (const row of staged) await attemptTrigger(row);
  } catch (e) {
    reportSentryError(e, { subsystem: "payments" });
    console.error(`[org-payout] ${site} notify attempt failed:`, e);
  }
}

export async function markOrgPayoutFailed(
  payoutId: string,
  reason: string,
): Promise<{ wasNoOp: boolean; status: PayoutStatus }> {
  return markOrgPayoutFailedInternal(payoutId, reason, "FAILED");
}

export async function markOrgPayoutReversed(
  payoutId: string,
  reason: string,
): Promise<{ wasNoOp: boolean; status: PayoutStatus }> {
  const reversalTx = withSerializableRetry(() =>
    prisma.$transaction(
      async (tx) => {
        const postClaim = await tx.organizationPayout.updateMany({
          where: { id: payoutId, status: "COMPLETED" },
          data: {
            status: "REVERSED",
            failureReason: reason.slice(0, 500),
            failedAt: new Date(),
          },
        });
        if (postClaim.count > 0) {
          const payout = await tx.organizationPayout.findUniqueOrThrow({
            where: { id: payoutId },
            select: {
              id: true,
              organizationId: true,
              orgPayoutAccountId: true,
              sentFundAccountId: true,
              organization: {
                select: {
                  name: true,
                  payoutAccount: { select: { razorpayFundAccountId: true } },
                },
              },
              gatewayPayoutId: true,
              netPayoutPaise: true,
              amountPaise: true,
              tdsAmountPaise: true,
            },
          });

          // The account this payout was sent to returned the money: it stops being payable until it is verified again. The
          // row is edited in place, so one that now names another account never held this money and stays payable.
          const earlierAccount = orgWentToEarlierAccount(
            payout.sentFundAccountId,
            payout.organization.payoutAccount,
          );
          const suspended =
            payout.orgPayoutAccountId && !earlierAccount
              ? await tx.organizationPayoutAccount.updateMany({
                  where: {
                    id: payout.orgPayoutAccountId,
                    status: { in: ORG_PAYOUT_ACCOUNT_ALLOWED_FROM.SUSPENDED },
                  },
                  data: { status: "SUSPENDED" },
                })
              : { count: 0 };
          const noticeReason = earlierAccount
            ? PAYOUT_ACCOUNT_PAUSED_NOTICE.ORG_EARLIER
            : suspended.count > 0
              ? PAYOUT_ACCOUNT_PAUSED_NOTICE.ORG
              : reason.slice(0, 200);

          await returnOrgShares(tx, payoutId, "PAID");

          const orgTds = payout.tdsAmountPaise ?? 0;
          const recoveredPaise = await clawbackRecoveredPaise(tx, payoutId);
          assertOrgPayoutWithholdingIdentity(payout, recoveredPaise);
          if (payout.netPayoutPaise - recoveredPaise > 0) {
            await postLedgerTxn(tx, {
              idempotencyKey: `orgpayout-reversal:${payoutId}`,
              kind: "ORG_PAYOUT",
              payoutId,
              postings: buildPayoutReversalPostings({
                payableAccount: {
                  kind: "ORG_PAYABLE",
                  organizationId: payout.organizationId,
                },
                grossPayablePaise: payout.netPayoutPaise - recoveredPaise,
                netCashPaise: payout.amountPaise,
                tdsPaise: orgTds,
              }),
            });
          }
          await returnPayoutFee(tx, payout);

          await recordOrgTdsReversal(tx, {
            orgPayoutId: payoutId,
            organizationId: payout.organizationId,
            reversalBasis: { kind: "FULL" },
          });
          await releaseClawbackRecovery(tx, payoutId);
          const voided = await voidClawbacksRaisedOnPayout(tx, {
            payoutId,
            organizationId: payout.organizationId,
          });
          if (voided.alreadyRecoveredPaise > 0) {
            await recordSystemEventSafe({
              db: tx,
              organizationId: payout.organizationId,
              category: "PAYOUT",
              severity: "ERROR",
              message: `PAYOUT_REVERSED_CLAWBACK_ALREADY_RECOVERED: org payout ${payoutId} was reversed after ${voided.alreadyRecoveredPaise}p of the clawbacks raised on it had been recovered from later payouts; that sum is owed back to the organisation`,
              context: {
                payoutId,
                organizationId: payout.organizationId,
                ...voided,
              },
            });
          }

          await recordOrgPayoutFailureOutcome(tx, {
            organizationId: payout.organizationId,
            payoutId,
            kind: "REVERSED",
            reversedFrom: "COMPLETED",
            reason,
          });

          const notifyStaged = await notifyOrgPayoutFailed(
            payout.organizationId,
            {
              orgName: payout.organization.name,
              payoutId,
              amountPaise: payout.amountPaise,
              netPayoutPaise: payout.netPayoutPaise,
              tdsAmountPaise: payout.tdsAmountPaise ?? 0,
              currency: SETTLEMENT_CURRENCY,
              reason: noticeReason,
              kind: "REVERSED",
              dashboardUrl: `${getAppUrl()}/dashboard/organization/${payout.organizationId}/payouts`,
            },
            { tx, entityRef: `orgPayout:${payoutId}` },
          );
          const notifyEmails = await stageOrgPayoutEmailsInTx(tx, {
            organizationId: payout.organizationId,
            orgName: payout.organization.name,
            payoutId,
            status: "REVERSED",
            amountPaise: payout.amountPaise,
            currency: SETTLEMENT_CURRENCY,
            tdsAmountPaise: payout.tdsAmountPaise ?? 0,
            reason: noticeReason,
          });

          return {
            wasNoOp: false,
            status: "REVERSED" as PayoutStatus,
            notifyStaged,
            notifyEmails,
            notify: {
              organizationId: payout.organizationId,
              orgName: payout.organization.name,
              amountPaise: payout.amountPaise,
              netPayoutPaise: payout.netPayoutPaise,
              tdsAmountPaise: payout.tdsAmountPaise ?? 0,
              currency: SETTLEMENT_CURRENCY,
            },
          };
        }

        const preClaim = await tx.organizationPayout.updateMany({
          where: {
            id: payoutId,
            status: { in: ["PENDING", "APPROVED", "PROCESSING"] },
          },
          data: {
            status: "REVERSED",
            failureReason: reason.slice(0, 500),
            failedAt: new Date(),
            needsReconciliationAt: null,
          },
        });
        if (preClaim.count === 0) {
          const current = await tx.organizationPayout.findUnique({
            where: { id: payoutId },
            select: { status: true },
          });
          if (!current) {
            throw new PayoutValidationError(
              `Payout ${payoutId} not found`,
              404,
            );
          }
          return {
            wasNoOp: true,
            status: current.status,
            notifyStaged: [],
            notifyEmails: [] as StagedRecipientEmail[],
            notify: null,
          };
        }

        return settleUnpaidOrgPayoutTx(tx, {
          payoutId,
          kind: "REVERSED",
          reversedFrom: "PROCESSING",
          reason,
        });
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
    ),
  );

  const txResult = await reversalTx.catch(async (err: unknown) => {
    if (err instanceof OrgPayoutWithholdingMismatchError) {
      await reportOrgPayoutWithholdingMismatch(err, "markOrgPayoutReversed");
    }
    throw err;
  });

  if (!txResult.wasNoOp) {
    await Promise.allSettled([
      attemptStagedBells(txResult.notifyStaged, "REVERSED"),
      ...(txResult.notifyEmails.length > 0
        ? [
            attemptStagedEmails(
              txResult.notifyEmails,
              MONEY_EMAIL_TYPES.PAYOUT_STATUS,
              EMAIL_BUDGET_MS.WEBHOOK,
            ),
          ]
        : txResult.notify
          ? [
              emailOrgPayoutFailed(
                payoutId,
                "REVERSED",
                reason,
                txResult.notify,
              ),
            ]
          : []),
    ]);
  }

  return { wasNoOp: txResult.wasNoOp, status: txResult.status };
}

export interface OrgBatchResult {
  success: boolean;
  orgsScanned: number;
  payoutsCreated: number;
  payoutsAlreadyExisted: number;
  totalAmount: number;
  skippedNotEligible: number;
  /** Orgs whose batch threw something other than a lock or validation refusal. */
  failed: number;
  /** Eligible orgs this run did not reach because `limit` was spent. */
  remaining: number;
  /** The stop switch was on, so the run minted nothing more once it read it. */
  stopped: boolean;
  errors: string[];
}

/**
 * The scheduled org batch. Each org's period starts at its oldest READY,
 * unbatched earning before `periodEnd`, so a late-released or returned earning
 * is still batched; the key is per org per `periodEnd`, one payout per window.
 */
export async function createOrgPayoutBatches(opts?: {
  periodEnd?: Date;
  /** Caps the payouts created plus failures; already-batched and refused orgs do not count. */
  limit?: number;
  /** The admin who started a manual run; scheduled runs leave it unset and mint as SYSTEM_CRON. */
  createdBy?: string;
  /** True once the run must stop starting organisations; the rest are reported as `remaining`. */
  pastDeadline?: RunDeadline;
}): Promise<OrgBatchResult> {
  const { createHash } = await import("crypto");
  const { getActiveOrgMaintenanceWindow } = await import("@/lib/maintenance");
  const periodEnd = opts?.periodEnd ?? new Date();

  const result: OrgBatchResult = {
    success: false,
    orgsScanned: 0,
    payoutsCreated: 0,
    payoutsAlreadyExisted: 0,
    totalAmount: 0,
    skippedNotEligible: 0,
    failed: 0,
    remaining: 0,
    stopped: false,
    errors: [],
  };

  if ((await readPayoutControls(prisma)).payoutsStopped) {
    result.success = true;
    result.stopped = true;
    return result;
  }

  const eligible = await prisma.organizationEarnings.groupBy({
    by: ["organizationId"],
    where: {
      status: "READY",
      orgPayoutId: null,
      createdAt: { lt: periodEnd },
      payment: payableOrgPayment(),
    },
    orderBy: { organizationId: "asc" },
    _count: true,
    _min: { createdAt: true },
  });
  result.orgsScanned = eligible.length;

  let visited = 0;
  const failures: Array<{ organizationId: string; error: string }> = [];
  for (const row of eligible) {
    if (
      opts?.limit !== undefined &&
      result.payoutsCreated + failures.length >= opts.limit
    ) {
      break;
    }
    if (opts?.pastDeadline?.()) break;
    visited += 1;
    const orgId = row.organizationId;
    const orgMaint = await getActiveOrgMaintenanceWindow(orgId);
    if (orgMaint && orgMaint.phase === "OFFLINE") {
      result.skippedNotEligible++;
      result.errors.push(
        `${orgId}: org-specific OFFLINE maintenance active (${orgMaint.reason ?? "no reason"}); skipped`,
      );
      continue;
    }

    const periodStart = row._min.createdAt ?? periodEnd;
    const idempotencyKey = createHash("sha256")
      .update(`scheduled:${orgId}:${periodEnd.toISOString()}`)
      .digest("hex");

    try {
      const out = await createOrgPayoutBatch(orgId, periodStart, periodEnd, {
        idempotencyKey,
        notes: `Weekly cron batch ${periodStart.toISOString()} → ${periodEnd.toISOString()}`,
        createdBy: opts?.createdBy,
      });
      if (out.alreadyExisted) {
        result.payoutsAlreadyExisted++;
      } else {
        result.payoutsCreated++;
        result.totalAmount += out.amountPaise;
      }
    } catch (err) {
      if (err instanceof PayoutLockError) {
        result.errors.push(`${orgId}: payout lock held; skipped`);
        continue;
      }
      // A stop that lands mid-run ends it.
      if (err instanceof PayoutCreationStoppedError) {
        result.stopped = true;
        break;
      }
      if (err instanceof PayoutValidationError) {
        result.skippedNotEligible++;
        result.errors.push(`${orgId}: ${err.message}`);
        continue;
      }
      const message = err instanceof Error ? err.message : String(err);
      failures.push({ organizationId: orgId, error: message.slice(0, 300) });
      result.errors.push(`${orgId}: ${message}`);
    }
  }

  result.failed = failures.length;
  if (failures.length > 0) {
    reportSentryMessage("org-payout-batch-failures", {
      subsystem: "payments",
      level: "error",
      extra: { periodEnd: periodEnd.toISOString(), failures },
      fingerprint: ["org-payout-batch-failures"],
    });
  }
  result.remaining = eligible.length - visited;
  result.success = true;
  return result;
}
