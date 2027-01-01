import {
  applyDisputeVerdictToBooking,
  lockDisputedSeatTx,
  flushFreezeNotices,
  freezePlanForDispute,
  type StagedFreezeNotices,
} from "@/lib/booking/dispute-freeze";
import type { Tx } from "@/lib/prisma";
import {
  refundNote,
  refundNoticeOverride,
} from "@/lib/payments/operations/refund-cause";
import prisma from "../../../lib/prisma";
import { gatewayCashAccount } from "@/lib/payments/ledger/gateway-account";
import { releaseTopUpHoldsAfterDisputeTx } from "@/lib/backoffice/top-up-hold";
import { postLedgerTxn, type Posting } from "@/lib/payments/ledger/post";
import { bookTopUpRefund } from "@/lib/payments/operations/wallet-refund";
import { prorate } from "@/lib/payments/utils/money";
import {
  isLegalDisputeTransition,
  isTerminalDisputeChange,
  mapDisputeStatus,
  recordedDeductionPaise,
  decidedStamp,
  disputeKeepsBookingFrozen,
  DISPUTE_FIGURE_MISMATCH_PREFIX,
} from "@/lib/payments/dispute-status";
import {
  latestLoss,
  lateRefundMessage,
  raiseLateRefund,
  raiseOverDeduction,
  raiseTakenTwice,
  splitOnSale,
  takenOffPaise,
} from "@/lib/payments/dispute-taken-twice";
import {
  goodwillCostPaise,
  reversedOnSharesPaise,
} from "@/lib/payments/operations/goodwill-cost";
import {
  DisputeStatus,
  EarningStatus,
  EarningsHoldReason,
  PaymentGateway,
  Prisma,
  PaymentStatus,
  RefundStatus,
  type LedgerAccountKind,
} from "@prisma/client";
import {
  getRazorpayClient,
  withRazorpaySdkTimeout,
} from "@/lib/payments/core/razorpay";
import { handlePayoutWebhook } from "@/lib/payments/payouts";
import type { GatewayFailure } from "@/lib/payments/payouts/payout-failure-class";
import {
  recordGatewayPayoutStatus,
  type GatewayStatusTarget,
} from "@/lib/payments/payouts/gateway-payout-status";
import { reportUnknownPayoutStatus } from "@/lib/payments/payouts/payout-service";
import {
  applyCappedEarningReversal,
  applyCappedOrgEarningReversal,
} from "@/lib/payments/payouts/earning-reversal-cas";
import {
  HOLDABLE_EARNING_STATUSES,
  placeEarningsHolds,
  releaseEarningsHolds,
} from "@/lib/payments/payouts/earnings-holds";
import {
  notifyRefundProcessed,
  notifyDisputeCreated,
  notifyDisputeResolved,
  attemptTrigger,
  type StagedTrigger,
} from "@/lib/novu";
import { notificationScope } from "@/lib/novu/workflows";
import { notifyOrgWalletTopupConfirmed } from "@/lib/novu/org-workflows";
import {
  sendOrgBillingEmail,
  stageDisputeNoticeEmail,
} from "@/lib/email/senders/money";
import { reverseCreditsForPayment } from "@/lib/referrals/service";
import { voidVestedReferralRewards } from "@/lib/referrals/credit-reversal";
import {
  gatewayCurrencyCode,
  requireGatewayCurrency,
  toSettlementCurrency,
} from "@/lib/payments/validation/currency-guards";
import { getAppUrl } from "@/lib/url";
import { goHref } from "@/lib/dashboard/go";
import {
  confirmTopUp,
  walletCredit,
  walletDebit,
  WalletInsufficientFundsError,
} from "@/lib/api/organizations/wallet";
import {
  applyRefundCascade,
  mintInvoiceRefundCreditNote,
  mintRefundCreditNote,
  remainingOrgInvoiceCreditPaise,
} from "@/lib/payments/operations/refund";
import { settleRefundSeatTx } from "@/lib/payments/operations/refund-seat";
import {
  recordReceiptDeductionTx,
  recordReceiptDispute,
  updateReceiptDispute,
  type ReceiptDisputeOutcome,
} from "@/lib/payments/receipt-dispute";
import type { ReceiptDisputeNotices } from "@/lib/payments/receipt-dispute-notices";
import { mintConsumerCreditNote } from "@/lib/payments/billing/consumer-invoice";
import {
  attemptCreditNotices,
  type CreditNotices,
} from "@/lib/payments/billing/credit-notices";
import { invoiceOutstandingPaise } from "@/lib/payments/billing/invoice-balance";
import { billRefundedTwice } from "@/lib/payments/billing/refunded-twice";
import { invoiceRefundDebits } from "@/lib/payments/billing/org-invoice-journal";
import {
  applyOrgInvoiceCapture,
  attemptSettledInvoiceNotices,
  settleCreditedInvoices,
  type SettledOrgInvoice,
  takeInvoiceRefundTx,
} from "@/lib/payments/billing/org-invoice-settlement";
import type { CaptureTimeEvidence } from "@/lib/payments/webhooks/capture-time";
import { isPastGstCreditNoteCutoff } from "@/lib/compliance/gst-credit-note-cutoff";
import { paymentsBehindPay } from "@/lib/payments/payouts/pay-behind";
import { takePayOfMemberLoss } from "@/lib/payments/operations/member-loss-shares";
import { cancelOpenPayoutsForPayments } from "@/lib/payments/payouts/cancel-open-payouts";
import {
  lockPaymentsTx,
  stopPayoutsForRefundTx,
} from "@/lib/payments/payouts/payment-hold";
import { allocateClawbackByPayee } from "@/lib/payments/payouts/earnings-reversal";
import {
  keptPaiseOf,
  lessKept,
  readKeptPay,
} from "@/lib/payments/payouts/kept-pay";
import { revokeStandaloneSaleEntitlement } from "@/lib/payments/digital-product-entitlement";
import {
  applyReversal,
  expertClawbackKey,
} from "@/lib/payments/operations/reversal-engine";
import { recordTdsReversal } from "@/lib/payments/tax/tds-service";
import { AUDIT_ACTIONS } from "@/lib/enterprise/audit-actions";
import { formatCurrencyAmount } from "@/utils/formatting";
import {
  recordSystemErrorSafe,
  recordSystemEvent,
  recordSystemEventSafe,
} from "@/lib/enterprise/system-events";
import { withSerializableRetry } from "@/lib/db/serializable-retry";
import { mapGatewayRefundStatus } from "@/lib/payments/refund-status";
import {
  applyParkedCaptureRefund,
  consoleNotesOf,
  findParkedCapture,
} from "@/lib/payments/operations/parked-capture-refund";
import {
  resettleOwedOnLateSuccess,
  makeOwedRefundDue,
} from "@/lib/payments/operations/refund-owed";
import { holdReleaseForRevivedRefundTx } from "@/lib/payments/operations/revived-refund-hold";
import {
  restoreOwedOnFailedRefund,
  countOwedDriveFailure,
  reportFailedSessionRefund,
} from "@/lib/payments/operations/owed-refund-failure";
import {
  EMAIL_BUDGET_MS,
  MONEY_EMAIL_TYPES,
  stageRefundProcessedEmail,
} from "@/lib/email";
import {
  attemptStaged as attemptStagedEmails,
  type StagedRecipientEmail,
} from "@/lib/email/send-to-recipients";
import { isId } from "@/schemas/common/id";
import { SETTLEMENT_CURRENCY } from "@/lib/payments/settlement-currency";

// Re-export payment handlers from lib (architectural fix)
export {
  handlePaymentSuccess,
  handlePaymentFailure,
} from "@/lib/payments/webhooks/handlers";

/**
 * #813/#812 — defer sentinel for the refund-before-capture race. A handler
 * returns this (rather than throwing) when an event is processable but the row
 * it needs hasn't been written yet. The Razorpay dispatcher SKIPS
 * markWebhookEventProcessed on a defer, leaving the WebhookEvent
 * isProcessed=false/error=null so the stuck-event sweeper re-drives it; a real
 * throw still records the error. See handleRefundCreated.
 */
export class DeferSignal {
  constructor(public readonly reason: string) {}
}

/**
 * Handle org-specific payment success (credit_purchase or invoice_payment).
 * These bypass the standard handlePaymentSuccess flow because they don't
 * involve appointments or booking confirmations.
 *
 * Razorpay order notes use `organizationId` as the canonical key — the
 * legacy `orgProfileId` alias pointed at the now-deleted OrganizationProfile
 * table and would silently corrupt audit writes if it ever held a stale
 * value. Producers (initiateTopUp, invoice-pay route) set
 * `notes.organizationId` directly.
 */
/**
 * #1654 — the post-commit half of a bell staged inside a transaction. A
 * function parameter, because the variable's only assignment happens inside
 * the tx callback, which TS's initializer narrowing cannot see past.
 */
async function attemptStaged(staged: StagedTrigger | null): Promise<void> {
  if (staged) await attemptTrigger(staged);
}

export async function handleOrgPaymentSuccess(
  notes: Record<string, string>,
  razorpayPaymentId?: string,
  /**
   * Authoritative amount captured at the gateway (paise). Must be passed
   * by the caller so we can reject `notes.amountPaise` tampering for
   * top-ups and reject under-paid invoices. When undefined (e.g. legacy
   * `order.paid` path that has no payment id) we fall back to trusting
   * notes but refuse to mark an invoice PAID.
   */
  gatewayAmountPaise?: number,
  /** The gateway order the capture was taken on, recorded on a parked invoice capture. */
  gatewayOrderId?: string,
  /** What the door knows of when the gateway took the money; it dates an invoice receipt. */
  captureTime?: CaptureTimeEvidence,
): Promise<void> {
  // credit_purchase settles the WalletTopUp via `confirmTopUp` from
  // lib/api/organizations/wallet.ts (idempotent on clientIdempotencyKey).
  // invoice_payment transitions OrganizationInvoice.status ISSUED → PAID.
  if (notes.type === "credit_purchase") {
    const { walletEntryOrderId, organizationId, amountPaise } = notes;
    if (!walletEntryOrderId) {
      console.error("[Webhook] credit_purchase missing walletEntryOrderId");
      return;
    }
    if (!razorpayPaymentId) {
      // order.paid carries the order-level event without a payment id
      // on this entity; we still need a payment id to record on the
      // WalletEntry. Skip — payment.captured (which DOES include the
      // payment id) handles the same logical event idempotently.
      console.log(
        `[Webhook] credit_purchase ${walletEntryOrderId} order-level event skipped; awaiting payment.captured`,
      );
      return;
    }
    const paise = Number(amountPaise);
    if (!Number.isFinite(paise) || paise <= 0) {
      console.error(
        `[Webhook] credit_purchase ${walletEntryOrderId} has invalid amountPaise notes value: ${amountPaise}`,
      );
      return;
    }
    // Defence-in-depth: `notes.amountPaise` is mutable metadata we
    // attach to the Razorpay order. Verify it matches what was actually
    // captured before crediting the wallet. A mismatch means either a
    // gateway anomaly or a tampered order — we log + return 200 so
    // Razorpay stops retrying, but we do NOT credit the wallet.
    if (gatewayAmountPaise !== undefined && paise !== gatewayAmountPaise) {
      console.error(
        `[Webhook] credit_purchase ${walletEntryOrderId} notes.amountPaise=${paise} ≠ gatewayAmount=${gatewayAmountPaise}. Skipping wallet credit.`,
      );
      if (organizationId) {
        await prisma.orgAuditLog
          .create({
            data: {
              organizationId,
              actorOrgMembershipId: null,
              category: "WALLET",
              action: AUDIT_ACTIONS.WALLET.WALLET_TOPUP,
              description: `Top-up amount mismatch: ${formatCurrencyAmount(paise, "INR")} expected, ${formatCurrencyAmount(gatewayAmountPaise, "INR")} charged`,
              details: {
                walletEntryOrderId,
                providerPaymentId: razorpayPaymentId,
                notesAmountPaise: paise,
                gatewayAmountPaise,
              },
            },
          })
          .catch((err) =>
            console.error(
              "[Webhook] Failed to write WALLET topup mismatch audit log:",
              err,
            ),
          );
      }
      return;
    }
    try {
      const result = await confirmTopUp(prisma, {
        clientIdempotencyKey: walletEntryOrderId,
        gatewayPaymentId: razorpayPaymentId,
        amountPaise: paise,
      });
      console.log(
        `[Webhook] credit_purchase confirmed=${result.confirmed} order=${walletEntryOrderId} org=${organizationId ?? "?"} balanceAfter=${result.balanceAfter ?? "?"}`,
      );
      const settledPaise = result.receivableSettledPaise ?? 0;
      const settledNote =
        settledPaise > 0
          ? `, ₹${(settledPaise / 100).toLocaleString("en-IN")} of it settled the org's open receivable`
          : "";
      const lateRefund = result.lateCaptureRefund;
      // The audit note is read by people: the reason is written in plain words, never as its code.
      const lateRefundWhy =
        lateRefund?.reason === "WALLET_FROZEN"
          ? "the wallet is frozen"
          : "the organisation is closed";
      const lateRefundNote = lateRefund
        ? `; late capture refunded to the card because ${lateRefundWhy}`
        : "";
      if (organizationId && result.confirmed) {
        await prisma.orgAuditLog
          .create({
            data: {
              organizationId,
              actorOrgMembershipId: null,
              category: "WALLET",
              action: AUDIT_ACTIONS.WALLET.WALLET_TOPUP_CONFIRMED,
              description: `Top-up confirmed: ₹${(paise / 100).toLocaleString("en-IN")}${settledNote}${lateRefundNote}`,
              details: {
                walletEntryOrderId,
                providerPaymentId: razorpayPaymentId,
                amountPaise: paise,
                receivableSettledPaise: settledPaise,
                lateCaptureRefund: lateRefund ?? null,
              },
            },
          })
          .catch((err) =>
            console.error(
              "[Webhook] Failed to write WALLET_TOPUP_CONFIRMED audit log:",
              err,
            ),
          );
      }
      if (organizationId && !result.confirmed && lateRefund) {
        await prisma.orgAuditLog
          .create({
            data: {
              organizationId,
              actorOrgMembershipId: null,
              category: "WALLET",
              action: AUDIT_ACTIONS.WALLET.WALLET_TOPUP,
              description: `Late top-up of ${formatCurrencyAmount(paise, "INR")} not credited: ${lateRefund.refundIssued ? "a card refund is on its way" : "it owes a card refund"} because ${lateRefundWhy}`,
              details: {
                walletEntryOrderId,
                providerPaymentId: razorpayPaymentId,
                amountPaise: paise,
                lateCaptureRefund: lateRefund,
              },
            },
          })
          .catch((err) =>
            console.error(
              "[Webhook] Failed to write the late top-up refund audit log:",
              err,
            ),
          );
      }
      // A late capture sent back to the card is no top-up the owners should be told about.
      if (organizationId && result.confirmed && !lateRefund) {
        // Novu bell notification to OWNERs. Look up org context inline
        // — the webhook is outside the HTTP session scope, so we can't
        // lean on `requireOrgAccess` to hand us `access.org`.
        const orgRow = await prisma.organization.findUnique({
          where: { id: organizationId },
          select: {
            name: true,
            billingAccount: {
              select: { walletBalancePaise: true },
            },
          },
        });
        if (orgRow) {
          const dashboardUrl = `${getAppUrl()}/dashboard/organization/${organizationId}/billing?tab=wallet`;
          const currency = SETTLEMENT_CURRENCY;
          const newBalancePaise =
            orgRow.billingAccount?.walletBalancePaise ?? 0;
          const owners =
            (await prisma.orgMembership?.findMany({
              where: { organizationId, status: "ACTIVE", role: "OWNER" },
              select: { userId: true },
            })) ?? [];
          await Promise.allSettled([
            notifyOrgWalletTopupConfirmed(
              organizationId,
              {
                orgName: orgRow.name,
                amountPaise: paise,
                currency,
                newBalancePaise,
                dashboardUrl,
              },
              // Two equal top-ups can leave one balance; the order tells them apart.
              { dedupeKey: `walletTopUp:${walletEntryOrderId}` },
            ),
            ...(owners.length > 0 &&
            typeof prisma.user?.findMany === "function" &&
            typeof prisma.emailOutbox?.create === "function"
              ? [
                  sendOrgBillingEmail(
                    {
                      recipientUserIds: owners.map((o) => o.userId),
                      organizationId,
                      orgName: orgRow.name,
                      kind: "WALLET_TOPUP_CONFIRMED",
                      amountPaise: paise,
                      currency,
                      newBalancePaise,
                      receivableSettledPaise: settledPaise,
                      dashboardUrl,
                    },
                    EMAIL_BUDGET_MS.WEBHOOK,
                  ),
                ]
              : []),
          ]);
        }
      }
    } catch (err) {
      console.error(
        `[Webhook] confirmTopUp failed for ${walletEntryOrderId}:`,
        err,
      );
      throw err; // bubble so the webhook record retains the error for retry
    }
  } else if (notes.type === "invoice_payment") {
    const { invoiceId, organizationId } = notes;
    if (!invoiceId) {
      console.error("[Webhook] invoice_payment missing invoiceId");
      return;
    }
    // No ISSUED→PAID without the captured amount and its payment id; the
    // payment.captured delivery carries both.
    if (gatewayAmountPaise === undefined || !razorpayPaymentId) {
      console.log(
        `[Webhook] invoice_payment ${invoiceId} deferred: no gateway amount (awaiting payment.captured)`,
      );
      return;
    }
    // Delivery is at-least-once: a throw rolls back and Razorpay retries.
    const outcome = await prisma.$transaction((tx) =>
      applyOrgInvoiceCapture(tx, {
        invoiceId,
        gatewayPaymentId: razorpayPaymentId,
        gatewayOrderId: gatewayOrderId ?? null,
        capturedPaise: gatewayAmountPaise,
        captureTime: captureTime ?? { kind: "payment_started" },
        notesOrganizationId: organizationId ?? null,
      }),
    );
    if (outcome.kind !== "PAID") {
      console.log(`[Webhook] invoice_payment ${invoiceId}: ${outcome.kind}`);
      return;
    }
    const { settled } = outcome;
    console.log(`[Webhook] Invoice paid: ${invoiceId}`);
    await prisma.orgAuditLog
      .create({
        data: {
          organizationId: settled.organizationId,
          actorOrgMembershipId: null,
          category: "INVOICE",
          action: AUDIT_ACTIONS.INVOICE.INVOICE_PAID,
          description: `Invoice ${settled.invoiceNumber} paid via webhook`,
          details: { invoiceId, providerPaymentId: razorpayPaymentId },
        },
      })
      .catch((err) =>
        console.error("[Webhook] Failed to write INVOICE_PAID audit log:", err),
      );
    await attemptSettledInvoiceNotices(settled);
  }
}

/**
 * Handle org-specific payment FAILURE (credit_purchase or invoice_payment).
 *
 * The legacy `handlePaymentFailure` path only knows about the B2C
 * `Payment` table — when a user's wallet top-up or invoice-payment fails
 * at the gateway, there is no `Payment` row for it. Without this
 * handler, a `payment.failed` webhook for an org top-up would silently
 * log "Payment record not found" and leave the pending `WalletEntry`
 * placeholder stuck in the DB forever (the cleanup cron would GC it
 * eventually, but we want to flip state immediately for a snappy UX).
 *
 * For top-ups: a PENDING row with no gatewayPaymentId is kept, so a retry of
 * the same order can still capture; `confirmTopUp` is the only path that
 * credits the wallet.
 *
 * For invoices: we clear `providerPaymentOrderId` so the next "Pay"
 * click at the UI creates a fresh Razorpay order (the idempotency
 * guard we introduced in Phase 1 reused the old order id; a failed
 * order must be discarded before retry).
 */
export async function handleOrgPaymentFailure(
  notes: Record<string, string>,
  providerPaymentId?: string,
): Promise<void> {
  if (notes.type === "credit_purchase") {
    const { walletEntryOrderId, organizationId } = notes;
    if (!walletEntryOrderId) {
      console.error(
        "[Webhook] credit_purchase.failed missing walletEntryOrderId",
      );
      return;
    }
    const pendingTopUp = await prisma.walletTopUp.findFirst({
      where: {
        clientIdempotencyKey: walletEntryOrderId,
        status: "PENDING",
        gatewayPaymentId: null,
      },
      select: { id: true },
    });
    console.log(
      `[Webhook] credit_purchase.failed recorded (pendingPreserved=${Boolean(pendingTopUp)}) order=${walletEntryOrderId}`,
    );
    if (organizationId && pendingTopUp) {
      await prisma.orgAuditLog
        .create({
          data: {
            organizationId,
            actorOrgMembershipId: null,
            category: "WALLET",
            action: AUDIT_ACTIONS.WALLET.WALLET_TOPUP,
            description: "Top-up failed at gateway",
            details: {
              walletEntryOrderId,
              providerPaymentId: providerPaymentId ?? null,
              outcome: "failed",
            },
          },
        })
        .catch((err) =>
          console.error(
            "[Webhook] Failed to write WALLET_TOPUP failure audit log:",
            err,
          ),
        );
    }
  } else if (notes.type === "invoice_payment") {
    const { invoiceId, organizationId } = notes;
    if (!invoiceId) {
      console.error("[Webhook] invoice_payment.failed missing invoiceId");
      return;
    }
    // A failed attempt leaves its order retryable and must not hide a later capture.
    console.log(
      `[Webhook] invoice_payment.failed retained provider order id for invoice ${invoiceId}`,
    );
    if (organizationId) {
      await prisma.orgAuditLog
        .create({
          data: {
            organizationId,
            actorOrgMembershipId: null,
            category: "INVOICE",
            action: AUDIT_ACTIONS.INVOICE.INVOICE_PAYMENT_INITIATED,
            description: "Invoice payment failed at gateway",
            details: {
              invoiceId,
              providerPaymentId: providerPaymentId ?? null,
              outcome: "failed",
            },
          },
        })
        .catch((err) =>
          console.error(
            "[Webhook] Failed to write invoice-payment-failed audit log:",
            err,
          ),
        );
    }
  }
}

// #1134 P1-2 — these three moved to lib/webhooks/event-log.ts so lib/ code (the
// Stream dispatch, which the stuck-event sweeper drives) can use them without
// importing from app/. Re-exported here so every existing caller is unchanged.
export {
  isDbHealthy,
  logWebhookEvent,
  markWebhookEventProcessed,
} from "@/lib/webhooks/event-log";

// ============================================================================
// Refund Webhook Handlers
// ============================================================================

/** A gateway refund event that was not booked, recorded once per gateway refund. */
interface UnmatchedRefundEvent {
  gatewayRefundId: string;
  orderId: string;
  /** Null when no Payment row holds the refunded payment. */
  paymentId: string | null;
  paymentStatus: PaymentStatus | null;
  gatewayPaymentId: string | null;
  capturedGatewayPaymentId: string | null;
  amountPaise: number;
  severity: "WARN" | "ERROR";
  reason: string;
}

const unmatchedRefundCorrelationId = (gatewayRefundId: string) =>
  `refund-unmatched:${gatewayRefundId}`;

type RefundEventDecision =
  | { kind: "book" }
  | { kind: "defer" }
  | { kind: "refuse"; severity: "WARN" | "ERROR"; reason: string };

/**
 * A refund event is booked only on a payment that reached SUCCEEDED, and only
 * when it refunds that row's captured gateway payment. Ids are compared on a
 * SUCCEEDED row alone: a row that never captured can hold a failed attempt's id.
 */
function decideRefundEvent(
  payment: { paymentStatus: PaymentStatus; gatewayPaymentId: string | null },
  incoming: RefundStatus,
  eventPaymentId: string | undefined,
  eventPaymentCaptured: boolean | undefined,
): RefundEventDecision {
  const awaitingCapture = payment.paymentStatus === PaymentStatus.PENDING;
  // A failed refund moved no money; it only settles a row already held.
  if (incoming === RefundStatus.FAILED) {
    return awaitingCapture ? { kind: "defer" } : { kind: "book" };
  }
  if (eventPaymentCaptured === false) {
    return {
      kind: "refuse",
      severity: "WARN",
      reason: "the refunded gateway payment was never captured",
    };
  }
  // The capture may still be on its way: the re-drive decides once it lands.
  if (awaitingCapture) return { kind: "defer" };
  if (payment.paymentStatus !== PaymentStatus.SUCCEEDED) {
    return {
      kind: "refuse",
      severity: "WARN",
      reason: `the order's payment is ${payment.paymentStatus} and was never captured`,
    };
  }
  if (
    eventPaymentId &&
    payment.gatewayPaymentId &&
    eventPaymentId !== payment.gatewayPaymentId
  ) {
    return {
      kind: "refuse",
      severity: "ERROR",
      reason: `it refunds ${eventPaymentId}, not the captured payment ${payment.gatewayPaymentId}`,
    };
  }
  return { kind: "book" };
}

/** True when the row settled the gateway payment a refund names, or either side names none to compare. */
function refundsSettledCapture(
  payment: { paymentStatus: PaymentStatus; gatewayPaymentId: string | null },
  refundedPaymentId: string | undefined,
): boolean {
  return (
    payment.paymentStatus === PaymentStatus.SUCCEEDED &&
    (!refundedPaymentId ||
      !payment.gatewayPaymentId ||
      payment.gatewayPaymentId === refundedPaymentId)
  );
}

/** The event to record for a refused refund, or null when this gateway refund already has one. */
async function unrecordedUnmatchedRefund(
  tx: Tx,
  event: UnmatchedRefundEvent,
): Promise<UnmatchedRefundEvent | null> {
  const recorded = await tx.systemEvent.findFirst({
    where: {
      category: "PAYMENT",
      correlationId: unmatchedRefundCorrelationId(event.gatewayRefundId),
    },
    select: { id: true },
  });
  return recorded ? null : event;
}

/** Written after the transaction commits; strict, so a failed insert fails the delivery. */
async function recordUnmatchedRefundEvent(
  event: UnmatchedRefundEvent,
): Promise<void> {
  const { severity, reason, ...context } = event;
  await recordSystemEvent({
    strict: true,
    category: "PAYMENT",
    severity,
    message: `Gateway refund ${event.gatewayRefundId} on order ${event.orderId} was not booked: ${reason}`,
    context: { ...context, reason },
    correlationId: unmatchedRefundCorrelationId(event.gatewayRefundId),
  });
}

/**
 * Handle refund created/processed event.
 *
 * Dispatches to one of three branches based on what the refund is paying
 * back:
 *   1. B2C appointment payment (`Payment` row keyed on `paymentIntent`):
 *      reverse expert earnings + referral credits (legacy path).
 *   2. Enterprise wallet top-up (`WalletEntry.providerPaymentId`):
 *      credit a compensating REFUND WalletEntry so the wallet balance
 *      decreases and FundingLedger stays balanced.
 *   3. Enterprise invoice payment (`OrganizationInvoice.providerPaymentId`):
 *      mark the invoice REFUNDED and reverse any bookings charged to it
 *      (program utilisation → wallet credit, if applicable).
 *
 * If the webhook resolves to none of the above, we log and return.
 * `providerPaymentId` (Razorpay `pay_<…>`) is optional and only used by
 * the org-level branches.
 */
export async function handleRefundCreated(
  refundId: string,
  paymentIntentId: string,
  amount: number,
  currency: string | undefined,
  status: string,
  providerPaymentId?: string,
  notes?: Record<string, string>,
  /** The event's embedded payment `captured` flag, when the event carries one. */
  eventPaymentCaptured?: boolean,
) {
  // A code that names no currency is refused before a deferral is chosen.
  gatewayCurrencyCode(currency);
  // Serializable + retry — the contract `applyRefundCascade` documents for
  // every driver ("Caller must pass a transaction client; the cascade itself
  // has no prisma.$transaction wrapper because it is meant to compose with
  // the caller's tx (Serializable required for race-safety)"). The app path
  // (refundPayment Phase 3b) and the backstop cron already comply; this
  // webhook-driven cascade ran under READ COMMITTED, so two distinct partial
  // refunds on one payment could interleave their earnings-reversal
  // read-modify-writes and silently lose an increment — overstating
  // readyAmount and over-paying the next payout batch. All gateway lookups
  // are hoisted into the dispatcher before this call, so no network I/O sits
  // inside the tx.
  // #1654 — the bell is staged inside the tx and sent only after COMMIT.
  let stagedNotification: StagedTrigger | null = null;
  // #1653 — the refund receipt email rides the same outbox: staged through
  // `tx`, attempted after commit. A retry re-runs the callback, so reset.
  let stagedEmails: StagedRecipientEmail[] = [];
  let unmatched: UnmatchedRefundEvent | null = null;
  // An invoice due again because its money went back twice: its notice, and what other credit paid at once.
  let creditNotices: CreditNotices | null = null;
  let settledByCredit: SettledOrgInvoice | null = null;
  const result = await withSerializableRetry(() =>
    prisma.$transaction(
      async (tx) => {
        stagedEmails = [];
        // A retried attempt must not inherit a bell staged by the aborted one.
        stagedNotification = null;
        unmatched = null;
        creditNotices = null;
        settledByCredit = null;
        // A refund of a parked capture is that capture's own, whatever row its order names.
        const parked = providerPaymentId
          ? await findParkedCapture(tx, providerPaymentId)
          : null;
        if (parked) {
          // A parked capture is refunded only in its own currency; any other code dead-letters the event.
          requireGatewayCurrency(currency, parked.currency);
          await applyParkedCaptureRefund(tx, parked, {
            gatewayRefundId: refundId,
            amountMinor: amount,
            status: mapGatewayRefundStatus(status),
            ...consoleNotesOf(notes),
          });
          return;
        }
        // Find the payment (B2C appointment path).
        //
        // #1353 — match on EITHER id. A refund webhook carries only the gateway's
        // `pay_…` payment id, so the dispatcher had to translate it into our order
        // id with a live `payments.fetch`; when that call failed it passed the
        // `pay_…` id through unchanged and a lookup keyed solely on `paymentIntent`
        // could never match it. The refund then deferred and was re-driven for up
        // to a week against a payment that had been captured all along. Now the id
        // the webhook actually carries is itself a key.
        //
        // Deliberately NOT filtered on `deletedAt: null`: the lookup this replaced
        // was a `findUnique` on `paymentIntent`, which reached soft-deleted rows
        // too. A Payment soft-deleted after capture still owes its refund event a
        // hearing — excluding it would defer the webhook and give up on it after
        // 168h, which is a money outcome, not a tidier query.
        const payment = await tx.payment.findFirst({
          where: {
            OR: [
              { paymentIntent: paymentIntentId },
              ...(providerPaymentId
                ? [{ gatewayPaymentId: providerPaymentId }]
                : []),
            ],
          },
        });

        if (payment) {
          const decision = decideRefundEvent(
            payment,
            mapGatewayRefundStatus(status),
            providerPaymentId,
            eventPaymentCaptured,
          );
          if (decision.kind === "defer") {
            return new DeferSignal(`refund_before_capture:${refundId}`);
          }
          // A foreign refund of a gateway payment this row did not settle may be of a capture yet to be parked.
          if (
            gatewayCurrencyCode(currency) !== SETTLEMENT_CURRENCY &&
            eventPaymentCaptured !== false &&
            !refundsSettledCapture(payment, providerPaymentId)
          ) {
            return new DeferSignal(`foreign_refund_before_capture:${refundId}`);
          }
          // Any currency but INR throws before an INR row is written, so the event dead-letters.
          toSettlementCurrency(currency);
          if (decision.kind === "refuse") {
            // Books nothing; one event per gateway refund, whatever redelivers it.
            unmatched = await unrecordedUnmatchedRefund(tx, {
              gatewayRefundId: refundId,
              orderId: payment.paymentIntent,
              paymentId: payment.id,
              paymentStatus: payment.paymentStatus,
              gatewayPaymentId: providerPaymentId ?? null,
              capturedGatewayPaymentId: payment.gatewayPaymentId,
              amountPaise: amount,
              severity: decision.severity,
              reason: decision.reason,
            });
            return;
          }
        }

        if (!payment) {
          // The event's own word that the payment was never captured is
          // decisive for a top-up, an invoice receipt and an unknown payment too.
          if (
            eventPaymentCaptured === false &&
            mapGatewayRefundStatus(status) !== RefundStatus.FAILED
          ) {
            toSettlementCurrency(currency);
            unmatched = await unrecordedUnmatchedRefund(tx, {
              gatewayRefundId: refundId,
              orderId: paymentIntentId,
              paymentId: null,
              paymentStatus: null,
              gatewayPaymentId: providerPaymentId ?? null,
              capturedGatewayPaymentId: null,
              amountPaise: amount,
              severity: "WARN",
              reason: "the refunded gateway payment was never captured",
            });
            return;
          }

          // Fall through to enterprise branches. We need the original
          // provider payment id (`pay_<…>`) to look up org-level rows.
          if (!providerPaymentId) {
            console.warn(
              `Payment not found for refund ${refundId} and no providerPaymentId supplied; cannot dispatch org-level refund`,
            );
            return;
          }

          // --- Enterprise wallet top-up refund ---
          const topUp = await tx.walletTopUp.findFirst({
            where: {
              gatewayPaymentId: providerPaymentId,
              status: { in: ["CONFIRMED", "FAILED"] },
            },
            select: {
              id: true,
              status: true,
              billingAccountId: true,
              amountPaise: true,
              clientIdempotencyKey: true,
            },
          });
          if (topUp) {
            toSettlementCurrency(currency);
            const mapped = mapGatewayRefundStatus(status);
            // A late capture's credit and refunds are booked together, by its confirm.
            if (topUp.status === "FAILED") {
              console.log(
                `Refund ${refundId} is for late top-up ${topUp.clientIdempotencyKey}; the orphaned-captures sweep books it`,
              );
              return;
            }
            if (mapped === "SUCCEEDED") {
              // The refund-remaining door books the same key first when it issued this refund.
              const booked = await bookTopUpRefund(tx, {
                topUp,
                refundId,
                amountPaise: amount,
              });
              if (!booked.booked) {
                console.log(
                  `💸 Top-up refund already booked for payment ${providerPaymentId}, skipping`,
                );
                return;
              }
              const shortfallNote =
                booked.shortfallPaise > 0
                  ? `; ${booked.shortfallPaise} paise booked as ORG_RECEIVABLE`
                  : "";
              console.log(
                `💸 Top-up refund ${refundId} booked: -${booked.clawbackPaise} paise on billingAccount ${topUp.billingAccountId}${shortfallNote}`,
              );
            }
            return;
          }

          // --- Enterprise invoice refund ---
          // The receipt keeps every payment's id; the invoice only its latest one's.
          const receipt = await tx.organizationInvoiceReceipt.findFirst({
            where: { reference: providerPaymentId, method: "GATEWAY" },
            select: { invoiceId: true },
          });
          const invoice = await tx.organizationInvoice.findUnique({
            where: receipt ? { id: receipt.invoiceId } : { providerPaymentId },
            select: {
              id: true,
              organizationId: true,
              invoiceNumber: true,
              subtotalPaise: true,
              totalPaise: true,
              status: true,
            },
          });
          if (invoice) {
            toSettlementCurrency(currency);
            const mapped = mapGatewayRefundStatus(status);
            if (mapped === "SUCCEEDED") {
              // Per-refund idempotency — keyed on the LEDGER JOURNAL, not the
              // credit note. The journal (`invoice-refund:<refundId>`) is the
              // one write that happens for EVERY booked refund, while
              // mintInvoiceRefundCreditNote legitimately returns null for DRAFT/
              // unissued invoices — a CN-only probe let redeliveries of those
              // re-run the audit log and (pre-#1128-fix) double the wallet
              // credit. postLedgerTxn's own idempotency stays as the second
              // layer; this probe just short-circuits before any side effects.
              // (The old invoice-status guard collapsed distinct refunds: the
              // first partial flipped the invoice REFUNDED and every later
              // partial was skipped wholesale — real cash left via the gateway
              // with no credit note, no wallet credit, no journal.)
              const alreadyBooked = await tx.ledgerTransaction.findUnique({
                where: { idempotencyKey: `invoice-refund:${refundId}` },
                select: { id: true },
              });
              if (alreadyBooked) {
                console.log(
                  `💸 Invoice refund ${refundId} already booked, skipping`,
                );
                return;
              }
              // Held first, so an invoice issued now can't use credit this refund is about to return.
              await tx.organizationInvoice.updateMany({
                where: { id: invoice.id },
                data: { updatedAt: new Date() },
              });
              const owedBeforePaise = await invoiceOutstandingPaise(
                tx,
                invoice.id,
              );
              // What a lost dispute already took back is not refunded again: that part is owed back by the gateway.
              const bookedPaise = await takeInvoiceRefundTx(tx, {
                gatewayPaymentId: providerPaymentId,
                refundId,
                amountPaise: amount,
              });
              if (bookedPaise === 0) return;

              // #776 / PR#785 review — mint the GST credit note (Sec 34) for the
              // refunded invoice. One per gateway refund, idempotent on gatewayRefundId.
              const { creditNoteId } = await mintInvoiceRefundCreditNote(tx, {
                invoiceId: invoice.id,
                gatewayRefundId: refundId,
                amountPaise: bookedPaise,
                reason: `Invoice ${invoice.invoiceNumber} refund`,
              });

              const onCredit = await billRefundedTwice(tx, invoice, {
                refundId,
                amountPaise: bookedPaise,
                owedBeforePaise,
              });
              creditNotices = onCredit.notices;
              settledByCredit = onCredit.settled;
              // Flip to REFUNDED only once cumulative credit notes cover the
              // invoice total and none of its money went elsewhere as credit;
              // partial refunds keep it PAID.
              const remainingCredit = await remainingOrgInvoiceCreditPaise(
                tx,
                invoice,
              );
              if (
                remainingCredit <= 0 &&
                !onCredit.staysOpen &&
                invoice.status !== "REFUNDED"
              ) {
                await tx.organizationInvoice.updateMany({
                  where: { id: invoice.id, status: invoice.status },
                  data: { status: "REFUNDED" },
                });
              }
              // NOTE: Booking-level utilization reversal is keyed on
              // individual Payment ids (BookingUtilization.paymentId @unique),
              // not on the invoice. Invoices that roll up many bookings do
              // not have a single paymentId to feed `reverseBookingUtilization`
              // — a follow-up phase (after the invoice-line-item schema lands)
              // will iterate over linked line-items and reverse each one
              // individually. For now, the balanced reversal journal below plus
              // the INVOICE_REFUNDED audit log is the guaranteed bookkeeping;
              // the operator runbook calls out bookings that may need manual
              // reversal.
              await tx.orgAuditLog
                .create({
                  data: {
                    organizationId: invoice.organizationId,
                    actorOrgMembershipId: null,
                    category: "INVOICE",
                    action: AUDIT_ACTIONS.INVOICE.INVOICE_REFUNDED,
                    description: `Invoice ${invoice.invoiceNumber} refunded (${formatCurrencyAmount(bookedPaise, SETTLEMENT_CURRENCY)})`,
                    details: {
                      invoiceId: invoice.id,
                      refundId,
                      amount: bookedPaise,
                      currency: SETTLEMENT_CURRENCY,
                      providerPaymentId,
                    },
                  },
                })
                .catch((err) =>
                  console.error(
                    `⚠️ Failed to write INVOICE_REFUNDED audit log:`,
                    err,
                  ),
                );
              // Balanced reversal journal. The credit side goes wherever the
              // value went: back to GATEWAY_CLEARING when the gateway returns the money, or
              // to the org's WALLET when the refund is granted as in-app credit
              // (fundingSource WALLET). The debit side comes from invoiceRefundDebits.
              //
              // #1128 (doctrine §1) — no swallow: a failed journal or wallet
              // credit propagates, the tx rolls back and the CN is never minted
              // without its money truth. The stuck-event sweeper re-drives the
              // errored row and the `invoice-refund:<refundId>` key keeps that safe.
              const ba = await tx.billingAccount.findFirst({
                where: { ownerOrgId: invoice.organizationId },
                select: { id: true, fundingSource: true },
              });
              const creditAsWallet =
                !!ba &&
                ba.fundingSource === "WALLET" &&
                !!invoice.organizationId;
              await postLedgerTxn(tx, {
                idempotencyKey: `invoice-refund:${refundId}`,
                kind: "INVOICE_REFUND",
                invoiceId: invoice.id,
                description: `Refund of invoice ${invoice.invoiceNumber} (gateway refund ${refundId})`,
                postings: [
                  ...(await invoiceRefundDebits(tx, {
                    invoiceId: invoice.id,
                    organizationId: invoice.organizationId,
                    amountPaise: bookedPaise,
                    creditNoteId,
                  })),
                  creditAsWallet
                    ? {
                        account: {
                          kind: "WALLET",
                          organizationId: invoice.organizationId,
                        },
                        direction: "CREDIT",
                        amountPaise: bookedPaise,
                      }
                    : {
                        account: gatewayCashAccount(),
                        direction: "CREDIT",
                        amountPaise: bookedPaise,
                      },
                ],
              });
              if (creditAsWallet && ba) {
                // Cache mirror of the Cr WALLET leg above — written only after
                // the journal succeeded so the two can never diverge here.
                await walletCredit(tx, {
                  billingAccountId: ba.id,
                  amountPaise: bookedPaise,
                  reason: "REFUND",
                  notes: `Invoice ${invoice.invoiceNumber} refund (${refundId})`,
                });
              }
              console.log(
                `💸 Invoice refund ${refundId} booked for invoice ${invoice.id}`,
              );
            }
            return;
          }

          // #813/#812 — the refund references a payment we can't find on ANY path.
          // The common cause is ordering: `refund.created` arrived before the
          // `payment.captured` that creates the Payment row. A plain return ACKs the
          // event (isProcessed=true/error=null) so it never re-runs; a throw stamps
          // error=true which the sweeper skips (it only re-drives error=null) — both
          // are permanent death on Razorpay (no redelivery after a 200). Instead
          // DEFER: the dispatcher skips the mark and the sweeper re-drives
          // until the payment lands (or the terminal age cap gives up).
          return new DeferSignal(
            `refund-before-capture: payment not yet recorded for refund ${refundId} (paymentIntent=${paymentIntentId}, providerPaymentId=${providerPaymentId})`,
          );
        }

        // Check if refund already exists
        const existingRefund = await tx.refund.findUnique({
          where: { refundId },
        });

        // FIX #4: Extract refund side effects into a helper so they run on BOTH
        // new refund creation AND status transitions (e.g. PENDING → SUCCEEDED).
        // FIX P2-1: Accepts refund amount for partial-refund-aware credit restoration.
        const runRefundSideEffects = async (
          paymentId: string,
          refundStatus: string,
          refundRowId: string,
          refundAmt?: number,
          originalPaymentAmt?: number,
        ): Promise<{ bookingOver?: boolean }> => {
          if (mapGatewayRefundStatus(refundStatus) !== "SUCCEEDED") return {};

          // #776 — route gateway refunds through the canonical cascade so card/app/cron
          // refunds share ONE engine: earnings + funding-leg + wallet + ledger +
          // booking-utilization + GST credit-note reversal, idempotent on
          // `Refund.cascadedAt`. The cascade allows PAID→REFUNDED.
          try {
            await applyRefundCascade(tx, {
              paymentId,
              refundId: refundRowId,
              amountPaise: refundAmt ?? originalPaymentAmt ?? 0,
              reason: "Gateway refund",
              initiatedByUserId: null,
            });
            console.log(`💰 Refund cascade applied for payment ${paymentId}`);
          } catch (cascadeError) {
            // #776 / PR#785 review — do NOT swallow. The cascade is idempotent
            // (Refund.cascadedAt, claimed at its start) and atomic, so rethrowing rolls
            // the tx back (the claim reverts) and the gateway redelivery / cascadedAt
            // backstop cron retry it — instead of committing a partial refund (e.g.
            // earnings reversed but the GST credit note un-minted, with no durable retry).
            console.error(
              `⚠️ Refund cascade failed for payment ${paymentId}:`,
              cascadeError,
            );
            throw cascadeError;
          }

          // Referral-credit restoration is NOT part of the cascade (v2 referral
          // ledger) — it runs here, and in the app path at the end of refund.ts
          // Phase 3b. It must run AFTER the Refund row reads SUCCEEDED, because it
          // derives its restoration target from the cumulative SUCCEEDED refund
          // total for the payment.
          //
          // This used to swallow its error, alone among the steps in this
          // transaction. A failure silently left a buyer's credits consumed against
          // a booking they were refunded for, with no actor to retry it. Rethrow
          // for the same reason the cascade above does: reverseCreditsForPayment is
          // re-entrant (the partial path nets against `restoredAmountPaise`, the full
          // path deletes the usage row), so rolling back and re-driving is safe and
          // is strictly better than committing a partial refund.
          const restored = await reverseCreditsForPayment(
            paymentId,
            tx,
            refundAmt,
            originalPaymentAmt,
            refundRowId,
          );
          if (restored > 0) {
            console.log(
              `🔄 Reversed ${restored} referral credits for refunded payment ${paymentId}`,
            );
          }
          // The booking seat is decided once, here, as the refund settles; the revocation sweep drives Stream.
          const { bookingOver } = await settleRefundSeatTx(tx, refundRowId);
          return { bookingOver };
        };

        if (existingRefund) {
          const newStatus = mapGatewayRefundStatus(status);
          if (existingRefund.status !== newStatus) {
            // Transition guard: PENDING is the only state a gateway event may
            // leave. SUCCEEDED / FAILED / CANCELLED are terminal here — a stale
            // or out-of-order delivery (e.g. `refund.created` with status
            // "pending" redelivered after `refund.processed`) must never
            // downgrade a settled refund into the unsweepable real-id-PENDING
            // limbo class. A late success on a locally FAILED row is the one
            // exception: the money left, so it settles and cascades once (`cascadedAt`).
            const lateSuccess =
              existingRefund.status === "FAILED" && newStatus === "SUCCEEDED";
            if (existingRefund.status !== "PENDING" && !lateSuccess) {
              console.log(
                `↩️ Refund ${refundId} already ${existingRefund.status}; ignoring ${status} event`,
              );
              return;
            }

            const claimed = await tx.refund.updateMany({
              where: { id: existingRefund.id, status: existingRefund.status },
              data: {
                status: newStatus,
                updatedAt: new Date(),
              },
            });
            if (claimed.count === 0) return;
            console.log(`✅ Refund ${refundId} status updated to ${newStatus}`);
            // A failed hand refund gives back the owed refund it settled; a late success takes it off again.
            if (newStatus === "FAILED") {
              await restoreOwedOnFailedRefund(tx, existingRefund.id);
              await countOwedDriveFailure(tx, existingRefund.id);
              await reportFailedSessionRefund(tx, existingRefund.id);
            }

            // Run side effects when transitioning TO SUCCEEDED
            if (newStatus === "SUCCEEDED") {
              // A row that was once failed gave its owed refund back; no-op otherwise.
              await resettleOwedOnLateSuccess(tx, existingRefund.id);
              if (lateSuccess)
                await holdReleaseForRevivedRefundTx(tx, existingRefund.id);
              const { bookingOver } = await runRefundSideEffects(
                payment.id,
                status,
                existingRefund.id,
                amount,
                payment.amountPaise,
              );
              const notification = await notifyRefundProcessed(
                payment.userId,
                {
                  ...notificationScope(payment.organizationId),
                  refundRowId: existingRefund.id,
                  amount,
                  currency: SETTLEMENT_CURRENCY,
                  note: refundNote(existingRefund.reason, amount, bookingOver),
                  dashboardUrl: `${getAppUrl()}${goHref("client", "payments")}`,
                },
                {
                  tx,
                  entityRef: `payment:${payment.id}`,
                  required: refundNoticeOverride(
                    existingRefund.reason,
                    payment.userId,
                  ),
                },
              );
              stagedNotification = notification?.staged ?? null;
              stagedEmails = await stageRefundProcessedEmail(tx, {
                userId: payment.userId,
                paymentId: payment.id,
                amountPaise: amount,
                currency: SETTLEMENT_CURRENCY,
                reason: existingRefund.reason,
                bookingOver,
              });
            }
          }
          return;
        }

        // PM-13 — a `refund.failed` for a refund we never recorded (e.g. a refund
        // initiated from the Razorpay dashboard, not our app) would otherwise mint
        // an orphan FAILED Refund row attached to the B2C payment. No money moves
        // either way on a failed refund, so there's nothing to record — skip it.
        const mappedNewStatus = mapGatewayRefundStatus(status);
        if (
          typeof notes?.reservationId === "string" &&
          isId(notes.reservationId) &&
          tx.refund.findFirst
        ) {
          const reservation = await tx.refund.findFirst({
            where: {
              id: notes.reservationId,
              paymentId: payment.id,
              amountPaise: amount,
              refundId: { startsWith: "pending_" },
            },
            select: { id: true, refundId: true, reason: true, status: true },
          });
          if (reservation) {
            // A placeholder already marked FAILED whose refund the gateway now
            // reports in flight or processed stays the one row for it: a pending
            // event returns it to PENDING, a success settles it.
            const revivesFailed =
              reservation.status === "FAILED" &&
              (mappedNewStatus === "PENDING" ||
                mappedNewStatus === "SUCCEEDED");
            const claimed = await tx.refund.updateMany({
              where: {
                id: reservation.id,
                status: revivesFailed ? "FAILED" : "PENDING",
                refundId: reservation.refundId,
              },
              data: {
                refundId,
                status: mappedNewStatus,
                updatedAt: new Date(),
              },
            });
            if (claimed.count > 0) {
              if (mappedNewStatus === "FAILED") {
                await restoreOwedOnFailedRefund(tx, reservation.id);
                await countOwedDriveFailure(tx, reservation.id);
                await reportFailedSessionRefund(tx, reservation.id);
              }
              // A late success takes its given-back owed refund off first; the hold then reads what is left.
              if (mappedNewStatus === "SUCCEEDED")
                await resettleOwedOnLateSuccess(tx, reservation.id);
              if (revivesFailed)
                await holdReleaseForRevivedRefundTx(tx, reservation.id);
              if (mappedNewStatus === "SUCCEEDED") {
                const { bookingOver } = await runRefundSideEffects(
                  payment.id,
                  status,
                  reservation.id,
                  amount,
                  payment.amountPaise,
                );
                const notification = await notifyRefundProcessed(
                  payment.userId,
                  {
                    ...notificationScope(payment.organizationId),
                    refundRowId: reservation.id,
                    amount,
                    currency: SETTLEMENT_CURRENCY,
                    note: refundNote(reservation.reason, amount, bookingOver),
                    dashboardUrl: `${getAppUrl()}${goHref("client", "payments")}`,
                  },
                  {
                    tx,
                    entityRef: `payment:${payment.id}`,
                    required: refundNoticeOverride(
                      reservation.reason,
                      payment.userId,
                    ),
                  },
                );
                stagedNotification = notification?.staged ?? null;
                stagedEmails = await stageRefundProcessedEmail(tx, {
                  userId: payment.userId,
                  paymentId: payment.id,
                  amountPaise: amount,
                  currency: SETTLEMENT_CURRENCY,
                  reason: reservation.reason,
                  bookingOver,
                });
              }
              return;
            }
            const rebound = await tx.refund.findUnique({
              where: { refundId },
              select: { id: true },
            });
            if (rebound) {
              return;
            }
          }
        }
        if (mappedNewStatus === "FAILED" && !existingRefund) {
          console.log(
            `↩️ Ignoring refund.failed for unknown refund ${refundId} (no existing row, no money movement)`,
          );
          return;
        }

        // A refund made at the gateway after a loss took the rest: the sale bears what it has left, the rest is taken twice.
        const live = await tx.payment.findUniqueOrThrow({
          where: { id: payment.id },
          select: {
            amountPaise: true,
            refunds: {
              select: {
                id: true,
                status: true,
                amountPaise: true,
                cascadedAt: true,
                deletedAt: true,
                metadata: true,
              },
            },
            disputes: {
              select: {
                id: true,
                disputeId: true,
                status: true,
                amountPaise: true,
                deductedAmountPaise: true,
                decidedAt: true,
              },
            },
          },
        });
        const { appliedPaise, takenTwicePaise } = splitOnSale(
          live.amountPaise,
          takenOffPaise(live),
          amount,
        );
        const loss = takenTwicePaise > 0 ? latestLoss(live.disputes) : null;
        if (loss) {
          // A refund still pending has moved no money: its success or failure decides.
          if (mappedNewStatus !== "SUCCEEDED") {
            console.log(
              `⏳ Refund ${refundId} is pending at the gateway after a loss took the sale; its outcome decides`,
            );
            return;
          }
          if (appliedPaise === 0) {
            await raiseLateRefund(tx, {
              disputeRowId: loss.id,
              disputeId: loss.disputeId,
              paymentId: payment.id,
              refundId,
              takenTwicePaise,
              message: `Gateway refund ${refundId} on order ${payment.paymentIntent} was not booked: the bank already took this payment back on a lost dispute, so the refund returned money twice. Ask Razorpay to reverse the refund or return the chargeback.`,
            });
            unmatched = await unrecordedUnmatchedRefund(tx, {
              gatewayRefundId: refundId,
              orderId: payment.paymentIntent,
              paymentId: payment.id,
              paymentStatus: payment.paymentStatus,
              gatewayPaymentId: providerPaymentId ?? null,
              capturedGatewayPaymentId: payment.gatewayPaymentId,
              amountPaise: amount,
              severity: "WARN",
              reason:
                "the bank already took this payment back on a lost dispute, so the refund returned money twice. Ask Razorpay to reverse the refund or return the chargeback",
            });
            return;
          }
          await raiseLateRefund(tx, {
            disputeRowId: loss.id,
            disputeId: loss.disputeId,
            paymentId: payment.id,
            refundId,
            takenTwicePaise,
            message: lateRefundMessage(
              loss.disputeId,
              refundId,
              takenTwicePaise,
            ),
          });
        }
        // Only the part the sale can still bear is booked; the row keeps what the gateway paid.
        const bookedPaise = loss ? appliedPaise : amount;

        // A refund with no reservation of ours in its notes was made by our team in the Razorpay
        // dashboard, so its cause is recorded as ours, never as the buyer's.
        const metadata = {
          ...(typeof notes?.reservationId !== "string" && {
            initiatedByUserId: null,
          }),
          ...(bookedPaise < amount && { gatewayAmountPaise: amount }),
        };
        await stopPayoutsForRefundTx(tx, payment.id);
        const createdRefund = await tx.refund.create({
          data: {
            amountPaise: bookedPaise,
            status: mappedNewStatus,
            refundId,
            paymentGateway: PaymentGateway.RAZORPAY,
            paymentId: payment.id,
            ...(Object.keys(metadata).length > 0 && { metadata }),
          },
          select: { id: true },
        });

        console.log(`✅ Refund ${refundId} created for payment ${payment.id}`);

        // Run side effects for new refunds that are already SUCCEEDED
        await runRefundSideEffects(
          payment.id,
          status,
          createdRefund.id,
          bookedPaise,
          payment.amountPaise,
        );

        if (mappedNewStatus === "SUCCEEDED") {
          // --- Novu notification (staged in the tx, attempted after commit) ---
          const notification = await notifyRefundProcessed(
            payment.userId,
            {
              // Payment.organizationId is the org tag (#PaymentOrgTag), so a refund
              // inherits the org-ness of the payment it reverses. dashboardUrl stays a
              // personal route deliberately: this goes to the PAYER, and an org billing
              // page is not readable by a LEARNER whose booking was org-sponsored.
              ...notificationScope(payment.organizationId),
              refundRowId: createdRefund.id,
              amount,
              currency: SETTLEMENT_CURRENCY,
              // #1527 — was a bare `/dashboard` router bounce; the recipient is
              // always the payer.
              dashboardUrl: `${getAppUrl()}${goHref("client", "payments")}`,
            },
            { tx, entityRef: `payment:${payment.id}` },
          );
          stagedNotification = notification?.staged ?? null;
          // #1653 — the email twin of the bell. Reads through `tx` only; the credit
          // note is minted inside the cascade and is not in scope here, so the
          // receipt omits its number rather than adding a query for it.
          stagedEmails = await stageRefundProcessedEmail(tx, {
            userId: payment.userId,
            paymentId: payment.id,
            amountPaise: amount,
            currency: SETTLEMENT_CURRENCY,
          });
        }
      },
      {
        isolationLevel: Prisma.TransactionIsolationLevel.Serializable,
        maxWait: 10_000,
        timeout: 15_000,
      },
    ),
  );
  if (unmatched) await recordUnmatchedRefundEvent(unmatched);
  if (creditNotices) await attemptCreditNotices(creditNotices);
  if (settledByCredit) await attemptSettledInvoiceNotices(settledByCredit);
  await attemptStaged(stagedNotification);
  await attemptStagedEmails(
    stagedEmails,
    MONEY_EMAIL_TYPES.REFUND_PROCESSED,
    EMAIL_BUDGET_MS.WEBHOOK,
  );
  return result;
}

// ============================================================================
// Dispute Webhook Handlers
// ============================================================================

const DISPUTE_HOLDABLE: EarningStatus[] = [
  ...HOLDABLE_EARNING_STATUSES,
  EarningStatus.HELD,
];

/**
 * Freezes the unpaid earnings the payment stands behind under this dispute's own hold. A payout
 * whose send has not started, claimed or not, is cancelled first and its other
 * earnings return to READY; one whose send started keeps its earnings.
 */
async function placeDisputeHolds(
  tx: Tx,
  payment: Parameters<typeof paymentsBehindPay>[0],
  disputeRowId: string,
  disputeId: string,
): Promise<{ expert: number; org: number }> {
  const paymentIds = paymentsBehindPay(payment);
  await cancelOpenPayoutsForPayments(
    tx,
    paymentIds,
    `Cancelled: linked payment entered dispute ${disputeId}`,
  );

  const hold = { reason: EarningsHoldReason.DISPUTE, sourceRef: disputeRowId };
  const expertIds = (
    await tx.expertEarnings.findMany({
      where: {
        paymentId: { in: paymentIds },
        status: { in: DISPUTE_HOLDABLE },
      },
      select: { id: true },
    })
  ).map((r) => r.id);
  const orgIds = (
    await tx.organizationEarnings.findMany({
      where: {
        paymentId: { in: paymentIds },
        status: { in: DISPUTE_HOLDABLE },
      },
      select: { id: true },
    })
  ).map((r) => r.id);
  const expert = await placeEarningsHolds(tx, "expert", expertIds, hold);
  const org = await placeEarningsHolds(tx, "org", orgIds, hold);
  return { expert: expert.length, org: org.length };
}

/** A dispute event the handlers did not adopt; their transaction returns it and changes nothing. */
interface UnadoptedDisputeEvent {
  severity: "ERROR" | "WARN";
  dispute: {
    id: string;
    disputeId: string;
    /** Null on an organisation's top-up, its invoice payment or a held capture. */
    paymentId: string | null;
    status: DisputeStatus;
  };
  incomingStatus: string;
  phase: string | null;
}

/** A dispute on a booking's payment; every other dispute settles in `lib/payments/receipt-dispute.ts`. */
function isBookingDispute<
  D extends { paymentId: string | null; payment: unknown },
>(
  dispute: D,
): dispute is D & { paymentId: string; payment: NonNullable<D["payment"]> } {
  return dispute.paymentId !== null;
}

/** What a dispute event answers once its receipt's own handler has run. */
async function finishReceiptDispute(
  outcome: ReceiptDisputeOutcome,
  webhookEventId: string | null,
): Promise<DeferSignal | undefined> {
  if (outcome.unadopted) {
    await recordUnadoptedDisputeEvent(outcome.unadopted, webhookEventId);
  }
  return outcome.deferReason ? new DeferSignal(outcome.deferReason) : undefined;
}

/**
 * Records an unadopted dispute event after its transaction commits, once per
 * webhook delivery: a stuck-event re-drive of the same delivery adds nothing.
 * Strict, so a failed insert fails the delivery and the re-drive records it.
 */
async function recordUnadoptedDisputeEvent(
  event: UnadoptedDisputeEvent,
  webhookEventId: string | null,
): Promise<void> {
  const { dispute, incomingStatus, phase } = event;
  const correlationId = webhookEventId ?? `dispute:${dispute.disputeId}`;
  if (webhookEventId) {
    const recorded = await prisma.systemEvent.findFirst({
      where: { category: "razorpay_webhook", correlationId },
      select: { id: true },
    });
    if (recorded) return;
  }
  const inPhase = phase ? ` in phase ${phase}` : "";
  await recordSystemEvent({
    strict: true,
    category: "razorpay_webhook",
    severity: event.severity,
    message: `Dispute ${dispute.disputeId} is ${dispute.status} but the gateway sent "${incomingStatus}"${inPhase}; its status and money were left unchanged`,
    context: {
      disputeId: dispute.disputeId,
      paymentId: dispute.paymentId,
      disputeRowId: dispute.id,
      storedStatus: dispute.status,
      incomingStatus,
      phase,
    },
    correlationId,
  });
}

/**
 * Handle dispute created event
 */
export async function handleDisputeCreated(
  disputeId: string,
  chargeId: string,
  amount: number,
  currency: string | undefined,
  reason: string,
  status: string,
  dueAt: number | null,
  isChargeRefundable: boolean,
  options?: {
    isRedrive?: boolean;
    phase?: string | null;
    webhookEventId?: string | null;
    /** Razorpay's `amount_deducted`, read when the dispute is first seen already decided. */
    amountDeductedPaise?: number | null;
  },
) {
  // Any currency but INR dead-letters before a deferral is chosen or an INR row is written.
  toSettlementCurrency(currency);
  const receipt = await recordReceiptDispute({
    disputeId,
    gatewayPaymentId: chargeId,
    amountPaise: amount,
    currency,
    reason,
    status,
    phase: options?.phase ?? null,
    dueAt: dueAt ? new Date(dueAt * 1000) : null,
    isChargeRefundable,
    amountDeductedPaise: options?.amountDeductedPaise ?? null,
  });
  if (receipt) {
    return finishReceiptDispute(receipt, options?.webhookEventId ?? null);
  }
  const gateway = PaymentGateway.RAZORPAY;
  const razorpayClient = getRazorpayClient();
  let resolvedPaymentIntent: string | undefined;

  const existingLocalPayment = prisma.payment?.findFirst
    ? await prisma.payment.findFirst({
        where: { gatewayPaymentId: chargeId },
        select: { paymentIntent: true },
      })
    : null;
  if (existingLocalPayment?.paymentIntent) {
    resolvedPaymentIntent = existingLocalPayment.paymentIntent;
  } else if (razorpayClient) {
    try {
      const rzpPayment = await withRazorpaySdkTimeout("payments.fetch", () =>
        razorpayClient.payments.fetch(chargeId),
      );
      if (rzpPayment.order_id) {
        resolvedPaymentIntent = rzpPayment.order_id;
      }
    } catch (error) {
      console.error(
        `Failed to fetch Razorpay payment ${chargeId} to link dispute:`,
        error,
      );
      if (!options?.isRedrive) {
        await recordSystemErrorSafe({
          category: "razorpay_webhook",
          summary: `CRITICAL_DISPUTE_UNLINKED: failed to fetch Razorpay payment ${chargeId} for dispute ${disputeId}`,
          err: error,
          context: { disputeId, chargeId, amount },
        });
      }
    }
  }

  let stagedNotification: StagedTrigger | null = null;
  let stagedDisputeEmails: StagedRecipientEmail[] = [];
  let stagedFreeze: StagedFreezeNotices | null = null;
  let unadopted: UnadoptedDisputeEvent | null = null;
  let firstSeenSettlement: DisputeVerdictSettlement | null = null;
  const result = await withSerializableRetry(() => {
    stagedNotification = null;
    stagedDisputeEmails = [];
    stagedFreeze = null;
    unadopted = null;
    firstSeenSettlement = null;
    return prisma.$transaction(
      async (tx) => {
        const payment = await tx.payment.findFirst({
          where: {
            OR: [
              ...(resolvedPaymentIntent
                ? [{ paymentIntent: resolvedPaymentIntent }]
                : []),
              { gatewayPaymentId: chargeId },
            ],
          },
        });

        if (!payment || payment.paymentStatus === "PENDING") {
          console.warn(
            `Payment not yet captured for dispute: ${disputeId} (status=${payment?.paymentStatus ?? "missing"})`,
          );
          return new DeferSignal(`dispute_before_payment:${disputeId}`);
        }

        // Check if dispute already exists
        const existingDispute = await tx.dispute.findUnique({
          where: { disputeId },
        });

        if (existingDispute) {
          const phase = options?.phase ?? null;
          if (
            isTerminalDisputeChange(
              existingDispute.status,
              mapDisputeStatus(status),
              phase,
            )
          ) {
            unadopted = {
              severity: "ERROR",
              dispute: existingDispute,
              incomingStatus: status,
              phase,
            };
          } else {
            console.log(`Dispute ${disputeId} already exists`);
            const filled = await fillUnrecordedDeduction(
              tx,
              {
                ...existingDispute,
                paymentId: payment.id,
                payment: {
                  amountPaise: payment.amountPaise,
                  parentPaymentId: payment.parentPaymentId,
                },
              },
              mapDisputeStatus(status),
              options?.amountDeductedPaise ?? null,
            );
            if (filled?.kind === "settled") {
              firstSeenSettlement = filled.settlement;
            }
          }
          // A dispute that still keeps its booking frozen has the freeze applied
          // when met again; a plan already paused finds its mark and is told nothing.
          if (disputeKeepsBookingFrozen(existingDispute)) {
            stagedFreeze = await freezePlanForDispute(tx, {
              paymentId: payment.id,
              disputeRowId: existingDispute.id,
              now: new Date(),
            });
          }
          return;
        }

        // Create dispute record. An unmapped gateway status falls back to the
        // protective NEEDS_RESPONSE hold — at creation the safe error is to
        // treat the dispute as live and hold earnings, never to drop it.
        const createdStatus = mapDisputeStatus(status);
        if (createdStatus === null) {
          console.warn(
            `Unknown dispute status "${status}" for ${disputeId} — defaulting to NEEDS_RESPONSE`,
          );
        }
        // A loss is recorded only with its ledger reversal: with no journal to reverse, nothing is written and the event waits.
        const deducted = options?.amountDeductedPaise ?? null;
        if (
          createdStatus !== null &&
          mayTakeMoneyBack(createdStatus, deducted) &&
          (await lacksJournalToReverse(tx, payment))
        ) {
          return new DeferSignal(
            `${DISPUTE_BEFORE_JOURNAL}:${disputeId}:${payment.id}`,
          );
        }
        // The payment before its payouts and earnings, as every door that moves them locks it.
        await lockPaymentsTx(tx, paymentsBehindPay(payment));
        const created = await tx.dispute.create({
          data: {
            amountPaise: amount,
            // What the bank took rides the write that records a dispute already decided.
            deductedAmountPaise: recordedDeductionPaise(
              createdStatus ?? "NEEDS_RESPONSE",
              amount,
              deducted,
            ),
            reason,
            status: createdStatus ?? "NEEDS_RESPONSE",
            ...decidedStamp(createdStatus ?? "NEEDS_RESPONSE"),
            disputeId,
            paymentGateway: gateway,
            dueAt: dueAt ? new Date(dueAt * 1000) : null,
            isChargeRefundable,
            paymentId: payment.id,
          },
        });

        console.log(
          `✅ Dispute ${disputeId} created for payment ${payment.id}`,
        );

        if (TERMINAL_DISPUTE_STATUSES.has(created.status)) {
          // First seen already decided: recorded, settled and announced as decided in this one transaction.
          if (mayTakeMoneyBack(created.status, deducted)) {
            // The loss reverses held shares, so the holds and the payout cancellation come first.
            await placeDisputeHolds(tx, payment, created.id, disputeId);
            firstSeenSettlement = await settleDisputeVerdict(
              tx,
              {
                id: created.id,
                disputeId,
                amountPaise: amount,
                paymentId: payment.id,
                payment: {
                  amountPaise: payment.amountPaise,
                  parentPaymentId: payment.parentPaymentId,
                },
              },
              created.status,
              deducted,
            );
          }
          // With no figure yet the booking is frozen as it would have been while open.
          if (disputeKeepsBookingFrozen(created)) {
            stagedFreeze = await freezePlanForDispute(tx, {
              paymentId: payment.id,
              disputeRowId: created.id,
              now: new Date(),
            });
          }
          const outcomeNotice = await stageDisputeUpdatedNotification(
            tx,
            {
              paymentId: payment.id,
              amountPaise: amount,
              reason,
              updatedAt: created.updatedAt,
            },
            created.status,
            created.status,
            disputeId,
            dueAt,
          );
          stagedNotification = outcomeNotice.notification;
          stagedDisputeEmails = outcomeNotice.emails;
          return;
        }

        const held = await placeDisputeHolds(
          tx,
          payment,
          created.id,
          disputeId,
        );
        if (held.expert + held.org > 0) {
          console.log(
            `🔒 ${held.expert} earnings and ${held.org} org earnings held due to dispute ${disputeId}`,
          );
        }

        // Recorded live: the plan the payment bought is frozen in this transaction.
        stagedFreeze = await freezePlanForDispute(tx, {
          paymentId: payment.id,
          disputeRowId: created.id,
          now: new Date(),
        });

        const dashboardUrl = `${getAppUrl()}${goHref("client", "payments")}`;
        const notifications = await notifyDisputeCreated(
          [payment.userId],
          {
            disputeId,
            amount,
            currency: SETTLEMENT_CURRENCY,
            reason,
            status: createdStatus ?? "NEEDS_RESPONSE",
            dashboardUrl,
          },
          { tx, entityRef: `dispute:${disputeId}` },
        );
        stagedNotification = notifications?.[0]?.staged ?? null;
        if (
          typeof tx.user?.findMany === "function" &&
          typeof tx.emailOutbox?.create === "function"
        ) {
          stagedDisputeEmails = await stageDisputeNoticeEmail(tx, {
            userId: payment.userId,
            disputeId,
            paymentId: payment.id,
            kind: "OPENED",
            amountPaise: amount,
            currency: SETTLEMENT_CURRENCY,
            reason,
            respondBy: dueAt ? new Date(dueAt * 1000) : null,
            dashboardUrl,
          });
        }
      },
      {
        isolationLevel: Prisma.TransactionIsolationLevel.Serializable,
        maxWait: 10_000,
        timeout: 15_000,
      },
    );
  });
  if (unadopted) {
    await recordUnadoptedDisputeEvent(
      unadopted,
      options?.webhookEventId ?? null,
    );
  }
  if (result instanceof DeferSignal && !options?.isRedrive) {
    const [reason, , paymentId] = result.reason.split(":");
    const noJournal = reason === DISPUTE_BEFORE_JOURNAL;
    await recordSystemErrorSafe({
      category: "razorpay_webhook",
      summary: noJournal
        ? `CRITICAL_DISPUTE_UNSETTLED: dispute ${disputeId} (${chargeId}) was first seen already lost and payment ${paymentId} has no booking journal to reverse; nothing was recorded and the event is retried`
        : `CRITICAL_DISPUTE_UNLINKED: no Payment matched dispute ${disputeId} (${chargeId})`,
      err: new Error(
        noJournal
          ? "Booking journal not found for dispute"
          : "Payment not found for dispute",
      ),
      context: { disputeId, chargeId, amount },
    });
  }
  await Promise.allSettled([
    attemptStaged(stagedNotification),
    attemptStagedEmails(
      stagedDisputeEmails,
      MONEY_EMAIL_TYPES.DISPUTE_NOTICE,
      EMAIL_BUDGET_MS.WEBHOOK,
    ),
  ]);
  if (stagedFreeze) await flushFreezeNotices(stagedFreeze);
  await reportFirstSeenSettlement(firstSeenSettlement);
  return result;
}

/**
 * A replay of the status a decided dispute already holds fills the deduction
 * it never recorded, by compare-and-set on the missing figure; a figure once
 * stored is never replaced. The fill that wins a verdict against the platform
 * runs its settlement on that figure in the same transaction, once, and makes
 * the refund owed on the payment due. A dispute an earlier runtime already
 * settled (no decision stamp, or its chargeback journal posted) is only given
 * its figure: nothing is settled again, and a figure other than the amount it
 * booked raises one needs-human finding. Null when nothing was filled.
 */
async function fillUnrecordedDeduction(
  tx: Tx,
  dispute: DisputeSettlementInput & {
    status: DisputeStatus;
    deductedAmountPaise: number | null;
    decidedAt: Date | null;
    updatedAt: Date;
  },
  replayedStatus: DisputeStatus | null,
  reportedPaise: number | null,
): Promise<
  | { kind: "settled"; settlement: DisputeVerdictSettlement }
  | { kind: "recorded" }
  | null
> {
  if (
    replayedStatus !== dispute.status ||
    !TERMINAL_DISPUTE_STATUSES.has(dispute.status) ||
    dispute.deductedAmountPaise !== null
  ) {
    return null;
  }
  const figure = recordedDeductionPaise(
    dispute.status,
    dispute.amountPaise,
    reportedPaise,
  );
  if (figure === null) return null;
  const settledEarlier = await earlierSettlementOf(tx, dispute);
  const filled = await tx.dispute.updateMany({
    where: {
      id: dispute.id,
      status: dispute.status,
      deductedAmountPaise: null,
    },
    data: {
      deductedAmountPaise: figure,
      ...(dispute.decidedAt ? {} : { decidedAt: dispute.updatedAt }),
    },
  });
  if (filled.count !== 1) return null;
  // A verdict in the platform's favour was settled when it was recorded.
  if (dispute.status === "WON" || dispute.status === "WARNING_CLOSED") {
    return { kind: "recorded" };
  }
  if (settledEarlier) {
    if (settledEarlier.bookedPaise !== figure) {
      await recordSystemEvent({
        db: tx,
        strict: true,
        category: "PAYMENT",
        severity: "WARN",
        message: `Dispute ${dispute.disputeId} was settled earlier ${earlierBookingCopy(settledEarlier.bookedPaise)}, and the bank reports it took ${formatCurrencyAmount(figure, "INR")}. Nothing was settled again: check the payment's refunds before posting any difference through the money doors.`,
        context: {
          disputeRowId: dispute.id,
          disputeId: dispute.disputeId,
          paymentId: dispute.paymentId,
          bookedPaise: settledEarlier.bookedPaise,
          figurePaise: figure,
        },
        correlationId: `${DISPUTE_FIGURE_MISMATCH_PREFIX}${dispute.id}`,
      });
    }
    if (reportedPaise !== null) {
      await raiseOverDeduction(tx, {
        disputeRowId: dispute.id,
        disputeId: dispute.disputeId,
        paymentId: dispute.paymentId,
        deductedPaise: reportedPaise,
        disputedPaise: dispute.amountPaise,
      });
    }
    await makeOwedRefundDue(tx, dispute.paymentId);
    return { kind: "recorded" };
  }
  const settlement = await settleDisputeOnFigure(
    tx,
    dispute,
    dispute.status,
    figure,
    reportedPaise,
  );
  await makeOwedRefundDue(tx, dispute.paymentId);
  return { kind: "settled", settlement };
}

/**
 * The settlement an earlier runtime already wrote for a decided dispute, read
 * from what it left: a verdict written before the decision stamp existed was
 * always settled with it, and a chargeback journal is only ever posted by a
 * settlement. A deferred verdict carries the stamp and posts no journal. The
 * booked amount is the journal's, or 0 for a closure settled as won.
 */
async function earlierSettlementOf(
  tx: Tx,
  dispute: { disputeId: string; status: DisputeStatus; decidedAt: Date | null },
): Promise<{ bookedPaise: number | null } | null> {
  const journal = await tx.ledgerTransaction.findUnique({
    where: { idempotencyKey: `chargeback:${dispute.disputeId}` },
    select: { entries: { select: { direction: true, amountPaise: true } } },
  });
  if (journal) {
    return {
      bookedPaise: journal.entries
        .filter((e) => e.direction === "CREDIT")
        .reduce((sum, e) => sum + Number(e.amountPaise), 0),
    };
  }
  if (dispute.decidedAt !== null) return null;
  return { bookedPaise: dispute.status === "CLOSED" ? 0 : null };
}

/** How an earlier settlement booked a dispute, for its mismatch finding. */
function earlierBookingCopy(bookedPaise: number | null): string {
  if (bookedPaise === null) return "with no chargeback journal";
  if (bookedPaise === 0) return "as won, with nothing taken";
  return `with a chargeback journal of ${formatCurrencyAmount(bookedPaise, "INR")}, net of any refund already made on the payment`;
}

/** Why an operator's figure for a dispute was not recorded. */
export class DisputeDeductionRefusal extends Error {
  constructor(
    readonly code:
      | "NOT_FOUND"
      | "NOT_AWAITING_FIGURE"
      | "FIGURE_ALREADY_RECORDED"
      | "INVALID_FIGURE",
    message: string,
    readonly status: number,
  ) {
    super(message);
    this.name = "DisputeDeductionRefusal";
  }
}

/**
 * An operator records what the bank took on a dispute decided against the
 * platform with no figure, read from the gateway's dashboard: the same fill
 * and settlement as a replay, through the same compare-and-set, so a webhook
 * that records it first wins and this one is refused.
 */
export async function recordDisputeDeductionTx(
  tx: Tx,
  disputeRowId: string,
  figurePaise: number,
): Promise<{
  deductedAmountPaise: number;
  settlement: DisputeVerdictSettlement;
  /** What to tell an organisation once the transaction commits. */
  receiptNotices: ReceiptDisputeNotices | null;
}> {
  const dispute = await tx.dispute.findUnique({
    where: { id: disputeRowId },
    include: {
      payment: {
        select: { id: true, amountPaise: true, parentPaymentId: true },
      },
    },
  });
  if (!dispute) {
    throw new DisputeDeductionRefusal("NOT_FOUND", "Dispute not found", 404);
  }
  // Settled against the platform with no figure, whichever runtime decided it.
  const awaitsFigure =
    (dispute.status === "LOST" ||
      dispute.status === "CHARGE_REFUNDED" ||
      dispute.status === "CLOSED") &&
    dispute.deductedAmountPaise === null;
  if (!awaitsFigure) {
    throw new DisputeDeductionRefusal(
      dispute.deductedAmountPaise === null
        ? "NOT_AWAITING_FIGURE"
        : "FIGURE_ALREADY_RECORDED",
      dispute.deductedAmountPaise === null
        ? "This dispute is not decided against us with a missing amount."
        : "The amount the bank took is already recorded for this dispute.",
      409,
    );
  }
  if (
    !Number.isSafeInteger(figurePaise) ||
    figurePaise < 0 ||
    figurePaise > dispute.amountPaise ||
    (figurePaise === 0 && dispute.status !== "CLOSED")
  ) {
    throw new DisputeDeductionRefusal(
      "INVALID_FIGURE",
      dispute.status === "CLOSED"
        ? "Enter what the bank took, from 0 up to the disputed amount."
        : "A lost dispute took money: enter what the bank took, above 0 and up to the disputed amount.",
      400,
    );
  }
  const receipt = isBookingDispute(dispute)
    ? null
    : await recordReceiptDeductionTx(tx, disputeRowId, figurePaise);
  const filled = isBookingDispute(dispute)
    ? await fillUnrecordedDeduction(tx, dispute, dispute.status, figurePaise)
    : receipt?.filled && { kind: "recorded" as const };
  if (!filled) {
    throw new DisputeDeductionRefusal(
      "FIGURE_ALREADY_RECORDED",
      "The amount the bank took was recorded meanwhile; nothing more was settled.",
      409,
    );
  }
  return {
    deductedAmountPaise: figurePaise,
    settlement:
      filled.kind === "settled"
        ? filled.settlement
        : noMismatch(NO_CLAWBACK_PAGE),
    receiptNotices: receipt?.notices ?? null,
  };
}

/** The deferral of a dispute first seen lost whose payment has no booking journal yet. */
const DISPUTE_BEFORE_JOURNAL = "dispute_before_booking_journal";

/** The journal a payment's money came in with: its booking's, or its own where a member pays for an extra session. */
async function saleJournal(tx: Tx, paymentId: string) {
  const journal = (idempotencyKey: string) =>
    tx.ledgerTransaction.findUnique({
      where: { idempotencyKey },
      include: { entries: { include: { account: true } } },
    });
  return (
    (await journal(`booking:${paymentId}`)) ??
    (await journal(`overage:${paymentId}`))
  );
}

/** True when a loss on this payment reverses its sale's journal and none is posted. */
async function lacksJournalToReverse(
  tx: Tx,
  payment: { id: string; organizationId: string | null },
): Promise<boolean> {
  // An org-rail payment's loss is charged to its funder, not reversed from the journal.
  const orgRailLegs = payment.organizationId
    ? await tx.paymentLeg.count({
        where: {
          paymentId: payment.id,
          source: { in: [...ORG_RAIL_LEG_SOURCES] },
        },
      })
    : 0;
  if (orgRailLegs > 0) return false;
  const sale = await saleJournal(tx, payment.id);
  return !sale || sale.entries.length === 0;
}

/** A verdict that takes, or may yet take, the disputed money back: a loss, or a closure with a deduction or none reported. */
function mayTakeMoneyBack(
  verdict: DisputeStatus,
  amountDeductedPaise: number | null,
): boolean {
  if (verdict === "LOST" || verdict === "CHARGE_REFUNDED") return true;
  return (
    verdict === "CLOSED" &&
    (amountDeductedPaise === null || amountDeductedPaise > 0)
  );
}

/** After the transaction that settled a first-seen verdict commits; a parameter so TS's narrowing cannot see the closure. */
async function reportFirstSeenSettlement(
  settlement: DisputeVerdictSettlement | null,
): Promise<void> {
  if (settlement?.deductionMismatch) {
    await recordDeductionMismatch(settlement.deductionMismatch);
  }
  if (settlement?.expertClawbackPage) {
    reportExpertClawbackPage(settlement.expertClawbackPage);
  }
}

/** Pages operations about paid shares a lost dispute booked as receivables; after the settlement commits. */
export function reportExpertClawbackPage(
  page: NonNullable<LostDisputeSettlement["expertClawbackPage"]>,
): void {
  void recordSystemErrorSafe({
    organizationId: null,
    category: "PAYOUT",
    summary: `Chargeback clawback needed: ${page.earnings} PAID expert earning(s) on dispute ${page.disputeId} — ${page.amountPaise} paise auto-booked as receivable(s) ${page.clawbackKeys.join(", ") || "none — collect by hand"}. The gross share reversed is ${page.grossReversedPaise} paise; the receivable is NET of TDS because the transfer was net, so collect the NET figure and do not pursue the withheld tax (it is reversed separately by recordTdsReversal).`,
    err: new Error("EXPERT_PAID_EARNING_CLAWBACK"),
    context: { ...page },
  });
}

/** The dispute a settlement acts on: the row id keys its holds and receivables. */
export interface DisputeSettlementInput {
  id: string;
  disputeId: string;
  amountPaise: number;
  paymentId: string;
  /** With the booking's payment, where it is a member's own beside one. */
  payment: { amountPaise: number; parentPaymentId: string | null };
}

export interface LostDisputeSettlement {
  expertClawbackPage: {
    disputeId: string;
    paymentId: string;
    /** NET auto-booked as receivable — the figure an operator can collect. */
    amountPaise: number;
    /**
     * GROSS share reversed; exceeds `amountPaise` by withheld TDS, which is
     * reversed by `recordTdsReversal`, never collected.
     */
    grossReversedPaise: number;
    earnings: number;
    /** Ledger keys of the auto-clawbacks actually posted for this dispute. */
    clawbackKeys: string[];
  } | null;
}

const NO_CLAWBACK_PAGE: LostDisputeSettlement = {
  expertClawbackPage: null,
};

/** Rows a lost chargeback reverses; PENDING/READY rows were frozen into HELD at creation. */
const LOST_REVERSIBLE: EarningStatus[] = [
  EarningStatus.HELD,
  EarningStatus.BATCHED,
  EarningStatus.PENDING_TRUST,
  EarningStatus.PAID,
];

/** Legs that mean an organisation, not a card, funded the payment. */
const ORG_RAIL_LEG_SOURCES = ["WALLET", "INVOICE_ACCRUAL", "LICENSE"] as const;

async function releaseDisputeHolds(
  tx: Tx,
  dispute: DisputeSettlementInput,
): Promise<void> {
  const match = {
    reasons: [EarningsHoldReason.DISPUTE],
    sourceRef: dispute.id,
  };
  const paymentId = {
    in: paymentsBehindPay({ id: dispute.paymentId, ...dispute.payment }),
  };
  const expertIds = (
    await tx.expertEarnings.findMany({
      where: { paymentId },
      select: { id: true },
    })
  ).map((r) => r.id);
  const orgIds = (
    await tx.organizationEarnings.findMany({
      where: { paymentId },
      select: { id: true },
    })
  ).map((r) => r.id);
  const expert = await releaseEarningsHolds(tx, "expert", expertIds, match);
  const org = await releaseEarningsHolds(tx, "org", orgIds, match);
  if (expert.released.length + org.released.length > 0) {
    console.log(
      `🔓 dispute ${dispute.disputeId} released its holds on ${expert.released.length} earnings and ${org.released.length} org earnings (${expert.restored.size + org.restored.size} left HELD)`,
    );
  }
}

/** WON, or a closed early-fraud warning: the money stays, so release this dispute's holds. */
export async function settleWonDispute(
  tx: Tx,
  dispute: DisputeSettlementInput,
): Promise<LostDisputeSettlement> {
  await releaseDisputeHolds(tx, dispute);
  return NO_CLAWBACK_PAGE;
}

/** What the payment's other settled facts have taken off the sale before this loss (`takenOffPaise`), and off the shares. */
async function takenBeforeLoss(
  tx: Tx,
  dispute: DisputeSettlementInput,
): Promise<{ salePaise: number; sharesPaise: number }> {
  const refunds = await tx.refund.findMany({
    where: {
      paymentId: dispute.paymentId,
      status: "SUCCEEDED",
      cascadedAt: { not: null },
      deletedAt: null,
    },
    select: {
      id: true,
      status: true,
      amountPaise: true,
      cascadedAt: true,
      deletedAt: true,
      metadata: true,
      purpose: true,
    },
  });
  const { goodwillCoveredPaise } = refunds.some((r) => r.purpose === "GOODWILL")
    ? await tx.payment.findUniqueOrThrow({
        where: { id: dispute.paymentId },
        select: { goodwillCoveredPaise: true },
      })
    : { goodwillCoveredPaise: 0 };
  const disputes = await tx.dispute.findMany({
    where: { paymentId: dispute.paymentId, id: { not: dispute.id } },
    select: {
      id: true,
      status: true,
      amountPaise: true,
      deductedAmountPaise: true,
      decidedAt: true,
    },
  });
  return {
    salePaise: takenOffPaise({ refunds, disputes }),
    sharesPaise: reversedOnSharesPaise({
      amountPaise: dispute.payment.amountPaise,
      goodwillCoveredPaise,
      refunds,
      disputes,
    }),
  };
}

/**
 * LOST / CHARGE_REFUNDED: a loss counts in full up to what is left of the sale
 * (`takenOffPaise`, from settled facts only), never above the disputed amount; that one figure reverses
 * its fraction of `payment.amountPaise` from every share on integers, sizes the
 * chargeback journal and the credit notes, then this dispute's hold is
 * released, so a partial loss leaves the rest payable. What the bank took
 * beyond it never falls on the sale: it is raised once for a person to recover
 * from the gateway. A plan's tranches bear the fraction of their sold total in
 * the refund order (`allocateClawbackByPayee`): undelivered first, paid last. A
 * share goes REFUNDED only once its whole amount is reversed.
 * Callers run it once, on the CAS that moves the dispute to its verdict.
 */
export async function settleLostDispute(
  tx: Tx,
  dispute: DisputeSettlementInput,
  lostAmountPaise: number,
): Promise<LostDisputeSettlement> {
  const { disputeId } = dispute;
  const lostPaise = Math.min(Math.max(0, lostAmountPaise), dispute.amountPaise);
  if (lostPaise <= 0) {
    await releaseDisputeHolds(tx, dispute);
    return NO_CLAWBACK_PAGE;
  }
  const { salePaise: takenBeforePaise, sharesPaise: sharesBeforePaise } =
    await takenBeforeLoss(tx, dispute);
  const { appliedPaise: salePaise } = splitOnSale(
    dispute.payment.amountPaise,
    takenBeforePaise,
    lostPaise,
  );
  const reversedBeforePaise = Math.min(
    dispute.payment.amountPaise,
    takenBeforePaise,
  );
  // The shares bear the loss in full, whatever goodwill had already given of the sale.
  const sharesAfterPaise = Math.min(
    dispute.payment.amountPaise,
    sharesBeforePaise + lostPaise,
  );
  if (lostPaise > salePaise) {
    await raiseTakenTwice(tx, {
      disputeRowId: dispute.id,
      disputeId: dispute.disputeId,
      paymentId: dispute.paymentId,
      lostPaise,
      salePaise,
    });
  }
  let expertClawbackPage: LostDisputeSettlement["expertClawbackPage"] = null;

  const orgFunded =
    (await tx.paymentLeg.count({
      where: {
        paymentId: dispute.paymentId,
        source: { in: [...ORG_RAIL_LEG_SOURCES] },
      },
    })) > 0;

  // A share's rounded part of the sale reversed once this loss lands, less what it already gave back, so split losses and refunds round as one.
  const shareTarget = (sharePaise: number, alreadyPaise: number): number =>
    Math.max(
      0,
      (dispute.payment.amountPaise > 0
        ? prorate(sharePaise, sharesAfterPaise, dispute.payment.amountPaise)
        : sharePaise) - alreadyPaise,
    );

  // Every share of the payment: a plan's tranche shares as sold size its loss, reversed ones included.
  const expertEarnings = await tx.expertEarnings.findMany({
    // Nothing left of the shares reverses none.
    where: {
      paymentId: dispute.paymentId,
      ...(sharesAfterPaise > sharesBeforePaise ? {} : { id: { in: [] } }),
    },
    select: {
      id: true,
      expertSharePaise: true,
      refundedSharePaise: true,
      expertProfileId: true,
      payoutId: true,
      status: true,
      cycleOrdinal: true,
      holdUntilAt: true,
      // Only a COMPLETED payout has cash to claw back.
      payout: { select: { status: true } },
    },
  });
  const lostExpertEarnings = expertEarnings.filter((e) =>
    LOST_REVERSIBLE.includes(e.status),
  );
  let expertManualRecoveryPaise = 0; // NET auto-booked (what we can actually collect)
  let expertGrossReversedPaise = 0; // GROSS share reversed (earnings, not cash)
  let expertManualRecoveryCount = 0;
  // Accumulated per payout and posted once after the loop: earnings
  // sharing a batch payout share one `clawback:<dispute>:<payout>` key.
  const expertClawbacks = new Map<
    string,
    { expertProfileId: string; amountPaise: number }
  >();
  const expertClawbackKeys: string[] = [];
  // A plan's tranches bear their sold total's target less what they already bear, unpaid first, so the order of losses never changes the sum.
  // Pay the platform left with its payee for an earlier refund is already borne.
  const kept = expertEarnings.some((e) => e.payoutId)
    ? await readKeptPay(tx, [dispute.paymentId])
    : [];
  const trancheAbsorb = allocateClawbackByPayee(
    lessKept(expertEarnings, kept),
    (rows) =>
      shareTarget(
        rows.reduce((total, e) => total + e.expertSharePaise, 0),
        rows.reduce((total, e) => total + e.refundedSharePaise, 0),
      ),
    (e) => LOST_REVERSIBLE.includes(e.status),
  );
  for (const earning of lostExpertEarnings) {
    const { reversedPaise: reversalNow } = await applyCappedEarningReversal(
      tx,
      earning,
      typeof earning.cycleOrdinal === "number"
        ? (trancheAbsorb.get(earning.id) ?? 0)
        : shareTarget(
            earning.expertSharePaise,
            earning.refundedSharePaise + keptPaiseOf(kept, [earning]),
          ),
      { cause: "CHARGEBACK", disputeId: dispute.id },
      LOST_REVERSIBLE,
    );
    const expertReversalApplied = reversalNow > 0;

    // Withholding deposited against a charged-back sale nets out of the next
    // return; the helper's dedup cap stops a double reversal after a refund.
    const tdsBack =
      earning.payoutId && expertReversalApplied
        ? await recordTdsReversal(tx, {
            payoutId: earning.payoutId,
            expertProfileId: earning.expertProfileId,
            earning: { id: earning.id, reversedSharePaise: reversalNow },
          })
        : null;

    // A PAID share already left in a COMPLETED payout: the receivable is the
    // share reversed less the tax given back on it.
    const netClawbackPaise = Math.max(
      0,
      reversalNow - (tdsBack?.reversedPaise ?? 0),
    );

    if (earning.status === "PAID" && expertReversalApplied) {
      expertManualRecoveryPaise += netClawbackPaise;
      expertGrossReversedPaise += reversalNow;
      expertManualRecoveryCount++;
      // Only a COMPLETED payout moved cash. An org-rail payment's funder bore
      // the chargeback (applyOrgChargeback), so no expert receivable.
      if (
        !orgFunded &&
        earning.payoutId &&
        earning.payout?.status === "COMPLETED" &&
        netClawbackPaise > 0
      ) {
        const prior = expertClawbacks.get(earning.payoutId);
        if (prior) {
          prior.amountPaise += netClawbackPaise;
        } else {
          expertClawbacks.set(earning.payoutId, {
            expertProfileId: earning.expertProfileId,
            amountPaise: netClawbackPaise,
          });
        }
      }
    }

    console.log(
      `💸 Earnings ${earning.id} reversed ${reversalNow} paise — dispute ${disputeId} lost`,
    );
  }
  // One receivable per (dispute, payout).
  const clawbackRefundId = `dispute:${dispute.id}`;
  for (const [expertPayoutId, claw] of expertClawbacks) {
    const applied = await applyReversal(tx, {
      source: {
        kind: "EXPERT_CLAWBACK",
        expertPayoutId,
        expertProfileId: claw.expertProfileId,
      },
      amountPaise: claw.amountPaise,
      reason: `chargeback lost (dispute ${disputeId})`,
      refundId: clawbackRefundId,
    });
    // Name only keys whose journal actually posted.
    if (applied.clawbackPosted) {
      expertClawbackKeys.push(
        expertClawbackKey(clawbackRefundId, expertPayoutId),
      );
    }
  }

  if (expertManualRecoveryCount > 0) {
    // Paged post-commit; names the earnings ops must collect.
    expertClawbackPage = {
      disputeId,
      paymentId: dispute.paymentId,
      amountPaise: expertManualRecoveryPaise,
      grossReversedPaise: expertGrossReversedPaise,
      earnings: expertManualRecoveryCount,
      clawbackKeys: expertClawbackKeys,
    };
  }

  // The HOST org's earnings, mirroring the expert loop. Distinct from
  // applyOrgChargeback below, which recovers the sponsor-FUNDER's money.
  const lostOrgEarnings = await tx.organizationEarnings.findMany({
    where: {
      paymentId: dispute.paymentId,
      status: { in: LOST_REVERSIBLE },
      ...(sharesAfterPaise > sharesBeforePaise ? {} : { id: { in: [] } }),
    },
    select: {
      id: true,
      orgSharePaise: true,
      refundedAmountPaise: true,
      organizationId: true,
      orgPayoutId: true,
      status: true,
      orgPayout: { select: { status: true } },
    },
  });
  const keptOfOrg = lostOrgEarnings.some((o) => o.orgPayoutId)
    ? await readKeptPay(tx, [dispute.paymentId])
    : [];
  for (const oe of lostOrgEarnings) {
    // The shared CAS writer pins the prior amount and writes an absolute
    // value, so two LOST disputes compose to min(share, a + b).
    const orgApplied = (
      await applyCappedOrgEarningReversal(
        tx,
        oe,
        shareTarget(
          oe.orgSharePaise,
          oe.refundedAmountPaise + keptPaiseOf(keptOfOrg, [oe]),
        ),
      )
    ).reversedPaise;

    if (
      oe.orgPayoutId &&
      oe.orgPayout?.status === "COMPLETED" &&
      orgApplied > 0
    ) {
      await applyReversal(tx, {
        source: {
          kind: "PAYOUT_CLAWBACK",
          orgPayoutId: oe.orgPayoutId,
          organizationId: oe.organizationId,
          orgEarningsId: oe.id,
        },
        amountPaise: orgApplied,
        reason: `chargeback lost (dispute ${disputeId})`,
        refundId: `dispute:${dispute.id}`,
      });
    }
  }

  const ofBooking = await takePayOfMemberLoss(tx, {
    id: dispute.id,
    disputeId,
    paymentId: dispute.paymentId,
    lostPaise,
    bookingPaymentId: dispute.payment.parentPaymentId,
  });
  if (ofBooking) expertClawbackPage = { disputeId, ...ofBooking };

  await releaseDisputeHolds(tx, dispute);

  // An org-rail payment's funder bears the chargeback: debit its wallet, or
  // book an ORG_RECEIVABLE. A card payment, org-tagged or not, reverses the
  // booking journal like any B2C sale.
  const disputedPayment = await tx.payment.findUnique({
    where: { id: dispute.paymentId },
    select: {
      id: true,
      organizationId: true,
      billingAccountId: true,
      amountPaise: true,
      paymentIntent: true,
      appointmentId: true,
    },
  });
  if (orgFunded && disputedPayment?.organizationId) {
    await applyOrgChargeback(tx, {
      paymentId: disputedPayment.id,
      organizationId: disputedPayment.organizationId,
      billingAccountId: disputedPayment.billingAccountId,
      amountPaise: salePaise,
      disputeId,
    });
  } else if (disputedPayment) {
    await applyB2cChargebackReversal(tx, {
      paymentId: disputedPayment.id,
      disputeId,
      amountPaise: salePaise,
      reversedBeforePaise,
      sharesBeforePaise,
      sharesAfterPaise,
      paymentAmountPaise: disputedPayment.amountPaise,
    });
  }

  // A lost chargeback reverses the sale: a s.34 credit note, idempotent on
  // CreditNote.disputeId; a no-op for a payment with no org invoice.
  if (salePaise > 0) {
    await mintRefundCreditNote(tx, {
      paymentId: dispute.paymentId,
      disputeId: dispute.id,
      amountPaise: salePaise,
      reason: `chargeback lost (dispute ${disputeId})`,
    });
    await settleCreditedInvoices(tx, disputedPayment?.organizationId ?? null);
  }

  // A lost chargeback on a standalone sale revokes the entitlement it granted.
  if (disputedPayment?.appointmentId === null) {
    await revokeStandaloneSaleEntitlement(tx, disputedPayment);
  }

  // A referral this payment vested loses the reward it has not spent yet.
  await voidVestedReferralRewards(tx, {
    paymentId: dispute.paymentId,
    disputeId,
    now: new Date(),
  });

  // The consumer invoice's own s.34 credit note; idempotent on
  // ConsumerCreditNote.disputeId, a no-op when none was issued.
  if (salePaise > 0) {
    await mintConsumerCreditNote(tx, {
      paymentId: dispute.paymentId,
      disputeId: dispute.id,
      amountPaise: salePaise,
      reason: `chargeback lost (dispute ${disputeId})`,
    });
  }

  return { expertClawbackPage };
}

/** A reported deduction other than the disputed amount, recorded once the settlement commits. */
export interface DeductionMismatch {
  disputeId: string;
  paymentId: string;
  disputeRowId: string;
  verdict: DisputeStatus;
  reportedDeductedPaise: number;
  disputedPaise: number;
  settledPaise: number;
}

export interface DisputeVerdictSettlement extends LostDisputeSettlement {
  deductionMismatch: DeductionMismatch | null;
}

/** A loss reported as other than the disputed amount, for the record written after the settlement commits. */
function deductionMismatchOf(
  dispute: DisputeSettlementInput,
  verdict: DisputeStatus,
  reportedPaise: number | null,
  settledPaise: number,
): DeductionMismatch | null {
  if (verdict !== "LOST" && verdict !== "CHARGE_REFUNDED") return null;
  if (reportedPaise === null || reportedPaise === dispute.amountPaise) {
    return null;
  }
  return {
    disputeId: dispute.disputeId,
    paymentId: dispute.paymentId,
    disputeRowId: dispute.id,
    verdict,
    reportedDeductedPaise: reportedPaise,
    disputedPaise: dispute.amountPaise,
    settledPaise,
  };
}

/** Callers run it after the settlement's transaction commits, so it is written once per settlement. */
export async function recordDeductionMismatch(
  mismatch: DeductionMismatch,
): Promise<void> {
  await recordSystemEventSafe({
    category: "razorpay_webhook",
    severity: "INFO",
    message: `Dispute ${mismatch.disputeId} ${mismatch.verdict}: the gateway reported ${mismatch.reportedDeductedPaise} paise deducted against ${mismatch.disputedPaise} paise disputed; settled on ${mismatch.settledPaise} paise`,
    context: { ...mismatch },
    correlationId: `dispute:${mismatch.disputeId}`,
  });
}

const noMismatch = (
  settlement: LostDisputeSettlement,
): DisputeVerdictSettlement => ({ ...settlement, deductionMismatch: null });

/**
 * The money half of a dispute verdict, shared by the webhook and the
 * reconcile-disputes poll so both write the same rows. `amountDeductedPaise`
 * is Razorpay's `amount_deducted`, or null when the gateway sent none.
 */
export async function settleDisputeVerdict(
  tx: Tx,
  dispute: DisputeSettlementInput,
  verdict: DisputeStatus,
  amountDeductedPaise: number | null,
): Promise<DisputeVerdictSettlement> {
  if (verdict === "WON" || verdict === "WARNING_CLOSED") {
    return settleDisputeOnFigure(tx, dispute, verdict, 0, amountDeductedPaise);
  }
  if (
    verdict !== "LOST" &&
    verdict !== "CHARGE_REFUNDED" &&
    verdict !== "CLOSED"
  ) {
    return noMismatch(NO_CLAWBACK_PAGE);
  }
  const figure = recordedDeductionPaise(
    verdict,
    dispute.amountPaise,
    amountDeductedPaise,
  );
  // Nothing final on a guess: the holds stay and the booking stays frozen until the figure arrives.
  if (figure === null) return noMismatch(NO_CLAWBACK_PAGE);
  return settleDisputeOnFigure(
    tx,
    dispute,
    verdict,
    figure,
    amountDeductedPaise,
  );
}

/**
 * The settlement on what the bank took, run once per dispute: by the verdict
 * that carries the figure, or by the fill that records it later. Above 0 the
 * loss is booked on that figure and the booking takes the adverse verdict;
 * 0 releases the holds and settles the booking in the platform's favour.
 */
async function settleDisputeOnFigure(
  tx: Tx,
  dispute: DisputeSettlementInput,
  verdict: DisputeStatus,
  figurePaise: number,
  reportedPaise: number | null,
): Promise<DisputeVerdictSettlement> {
  const settledAs = figurePaise > 0 ? "lost" : "won";
  if (settledAs === "lost") await lockDisputedSeatTx(tx, dispute.paymentId);
  const settlement =
    settledAs === "lost"
      ? await settleLostDispute(tx, dispute, figurePaise)
      : await settleWonDispute(tx, dispute);
  // The loss books at most the disputed amount; the rest the bank took goes to a person.
  if (settledAs === "lost" && reportedPaise !== null) {
    await raiseOverDeduction(tx, {
      disputeRowId: dispute.id,
      disputeId: dispute.disputeId,
      paymentId: dispute.paymentId,
      deductedPaise: reportedPaise,
      disputedPaise: dispute.amountPaise,
    });
  }
  // The plan the payment bought follows the money, in this same transaction.
  await applyDisputeVerdictToBooking(tx, {
    paymentId: dispute.paymentId,
    disputeRowId: dispute.id,
    settledAs,
    now: new Date(),
  });
  await releaseTopUpHoldsAfterDisputeTx(tx, dispute.paymentId);
  return {
    ...settlement,
    deductionMismatch:
      settledAs === "lost"
        ? deductionMismatchOf(dispute, verdict, reportedPaise, figurePaise)
        : null,
  };
}

/**
 * Handle dispute updated event (status change, evidence submitted, etc.)
 */
const TERMINAL_DISPUTE_STATUSES = new Set<DisputeStatus>([
  "WON",
  "LOST",
  "CHARGE_REFUNDED",
  "CLOSED",
  "WARNING_CLOSED",
]);

async function stageDisputeUpdatedNotification(
  tx: Tx,
  dispute: {
    paymentId: string;
    amountPaise: number;
    reason: string | null;
    /** The dispute's last write before this one. */
    updatedAt: Date;
  },
  priorStatus: DisputeStatus,
  mappedStatus: DisputeStatus,
  disputeId: string,
  respondBy?: number | null,
): Promise<{
  notification: StagedTrigger | null;
  emails: StagedRecipientEmail[];
}> {
  const canStageEmail =
    typeof tx.user?.findMany === "function" &&
    typeof tx.emailOutbox?.create === "function";
  const dashboardUrl = `${getAppUrl()}${goHref("client", "payments")}`;

  if (priorStatus === "UNDER_REVIEW" && mappedStatus === "NEEDS_RESPONSE") {
    const disputePayment = await tx.payment.findUnique({
      where: { id: dispute.paymentId },
    });
    if (!disputePayment) return { notification: null, emails: [] };
    const notifications = await notifyDisputeCreated(
      [disputePayment.userId],
      {
        disputeId,
        amount: dispute.amountPaise,
        currency: SETTLEMENT_CURRENCY,
        reason: dispute.reason || "",
        status: mappedStatus,
        dashboardUrl,
      },
      {
        tx,
        entityRef: `dispute:${disputeId}:reopened`,
        // The payload repeats the first notice's, so each reopening is keyed on the write it follows.
        dedupeKey: `dispute:${disputeId}:reopened:${dispute.updatedAt.getTime()}`,
      },
    );
    const emails = canStageEmail
      ? await stageDisputeNoticeEmail(tx, {
          userId: disputePayment.userId,
          disputeId,
          paymentId: dispute.paymentId,
          kind: "OPENED",
          amountPaise: dispute.amountPaise,
          currency: SETTLEMENT_CURRENCY,
          reason: dispute.reason,
          respondBy: respondBy ? new Date(respondBy * 1000) : null,
          dashboardUrl,
        })
      : [];
    return { notification: notifications?.[0]?.staged ?? null, emails };
  }

  if (TERMINAL_DISPUTE_STATUSES.has(mappedStatus)) {
    const disputePayment = await tx.payment.findUnique({
      where: { id: dispute.paymentId },
    });
    if (!disputePayment) return { notification: null, emails: [] };
    const notifications = await notifyDisputeResolved(
      [disputePayment.userId],
      {
        disputeId,
        amount: dispute.amountPaise,
        currency: SETTLEMENT_CURRENCY,
        reason: dispute.reason || undefined,
        status: mappedStatus,
        dashboardUrl,
      },
      { tx, entityRef: `dispute:${disputeId}` },
    );
    const emails = canStageEmail
      ? await stageDisputeNoticeEmail(tx, {
          userId: disputePayment.userId,
          disputeId,
          paymentId: dispute.paymentId,
          kind: "RESOLVED",
          amountPaise: dispute.amountPaise,
          currency: SETTLEMENT_CURRENCY,
          reason: dispute.reason,
          outcome: mappedStatus,
          dashboardUrl,
        })
      : [];
    return { notification: notifications?.[0]?.staged ?? null, emails };
  }

  return { notification: null, emails: [] };
}

export async function handleDisputeUpdated(
  disputeId: string,
  status: string,
  evidence: Prisma.InputJsonValue | null,
  respondBy?: number | null,
  amountDeductedPaise: number | null = null,
  phase: string | null = null,
  webhookEventId: string | null = null,
  /** The event's currency code; absent reads as INR. */
  currency: string | undefined = undefined,
) {
  // Any currency but INR dead-letters before an INR row is read for writing or a deferral is chosen.
  toSettlementCurrency(currency);
  const receipt = await updateReceiptDispute({
    disputeId,
    status,
    phase,
    dueAt: respondBy ? new Date(respondBy * 1000) : null,
    amountDeductedPaise,
    ...(evidence === null ? {} : { evidence }),
  });
  if (receipt) return finishReceiptDispute(receipt, webhookEventId);
  const txOutcome = await withSerializableRetry(() =>
    prisma.$transaction(
      async (tx) => {
        const stored = await tx.dispute.findUnique({
          where: { disputeId },
          include: {
            payment: {
              select: { id: true, amountPaise: true, parentPaymentId: true },
            },
          },
        });
        const dispute = stored && isBookingDispute(stored) ? stored : null;

        if (!dispute) {
          console.warn(`Dispute not found: ${disputeId}`);
          return {
            deferred: new DeferSignal("dispute_not_created_yet"),
            notification: null,
            emails: [] as StagedRecipientEmail[],
            clawbackPage: null,
          };
        }

        const mappedStatus = mapDisputeStatus(status);
        const priorStatus = dispute.status;
        const terminalChange = isTerminalDisputeChange(
          priorStatus,
          mappedStatus,
          phase,
        );
        if (mappedStatus === null) {
          return {
            notification: null,
            emails: [] as StagedRecipientEmail[],
            clawbackPage: null,
            unadopted: {
              severity: terminalChange ? "ERROR" : "WARN",
              dispute,
              incomingStatus: status,
              phase,
            } satisfies UnadoptedDisputeEvent,
          };
        }

        // A dispute that keeps its booking frozen has the freeze applied whenever it is met.
        const freezeIfHeld = (
          status: DisputeStatus,
          deducted: number | null,
        ) =>
          disputeKeepsBookingFrozen({ status, deductedAmountPaise: deducted })
            ? freezePlanForDispute(tx, {
                paymentId: dispute.paymentId,
                disputeRowId: dispute.id,
                now: new Date(),
              })
            : null;

        if (
          priorStatus === mappedStatus ||
          !isLegalDisputeTransition(priorStatus, mappedStatus)
        ) {
          const filled = terminalChange
            ? null
            : await fillUnrecordedDeduction(
                tx,
                dispute,
                mappedStatus,
                amountDeductedPaise,
              );
          return {
            notification: null,
            emails: [] as StagedRecipientEmail[],
            clawbackPage:
              filled?.kind === "settled"
                ? filled.settlement.expertClawbackPage
                : null,
            deductionMismatch:
              filled?.kind === "settled"
                ? filled.settlement.deductionMismatch
                : null,
            freeze: filled
              ? null
              : await freezeIfHeld(priorStatus, dispute.deductedAmountPaise),
            unadopted: terminalChange
              ? ({
                  severity: "ERROR",
                  dispute,
                  incomingStatus: status,
                  phase,
                } satisfies UnadoptedDisputeEvent)
              : null,
          };
        }

        const updateData = {
          status: mappedStatus,
          ...decidedStamp(mappedStatus),
          // What the bank took rides the write that moves the status: a figure, 0, or null for not known.
          deductedAmountPaise: recordedDeductionPaise(
            mappedStatus,
            dispute.amountPaise,
            amountDeductedPaise,
          ),
          ...(respondBy ? { dueAt: new Date(respondBy * 1000) } : {}),
          ...(evidence ? { evidence } : {}),
          updatedAt: new Date(),
        };
        if (tx.dispute.updateMany) {
          const updated = await tx.dispute.updateMany({
            where: { id: dispute.id, status: priorStatus },
            data: updateData,
          });
          if (updated.count === 0) {
            return {
              notification: null,
              emails: [] as StagedRecipientEmail[],
              clawbackPage: null,
            };
          }
        } else {
          await tx.dispute.update({
            where: { disputeId },
            data: updateData,
          });
        }

        const { expertClawbackPage: clawbackPage, deductionMismatch } =
          await settleDisputeVerdict(
            tx,
            dispute,
            mappedStatus,
            amountDeductedPaise,
          );

        const stagedNotice = await stageDisputeUpdatedNotification(
          tx,
          dispute,
          priorStatus,
          mappedStatus,
          disputeId,
          respondBy,
        );

        return {
          notification: stagedNotice.notification,
          emails: stagedNotice.emails,
          clawbackPage,
          deductionMismatch,
          freeze: await freezeIfHeld(
            mappedStatus,
            updateData.deductedAmountPaise,
          ),
        };
      },
      {
        isolationLevel: Prisma.TransactionIsolationLevel.Serializable,
        maxWait: 10_000,
        timeout: 15_000,
      },
    ),
  );

  await Promise.allSettled([
    attemptStaged(txOutcome.notification),
    attemptStagedEmails(
      txOutcome.emails,
      MONEY_EMAIL_TYPES.DISPUTE_NOTICE,
      EMAIL_BUDGET_MS.WEBHOOK,
    ),
  ]);

  if (txOutcome.freeze) await flushFreezeNotices(txOutcome.freeze);

  if (txOutcome.deductionMismatch) {
    await recordDeductionMismatch(txOutcome.deductionMismatch);
  }

  if (txOutcome.clawbackPage) {
    reportExpertClawbackPage(txOutcome.clawbackPage);
  }

  if (txOutcome.unadopted) {
    await recordUnadoptedDisputeEvent(txOutcome.unadopted, webhookEventId);
  }

  return txOutcome.deferred;
}

/**
 * #776 §C — settle a lost chargeback on an org-funded booking. The org funded
 * the booking, so the org bears the chargeback: debit its wallet. If the wallet
 * can't cover it (or there's no wallet), record the amount as an ORG_RECEIVABLE
 * the dunning flow pursues. Either way the gateway clearing (pulled by the bank)
 * is balanced by the org side. Idempotent on `chargeback:<disputeId>`.
 */
async function applyOrgChargeback(
  tx: Tx,
  params: {
    paymentId: string;
    organizationId: string;
    billingAccountId: string | null;
    amountPaise: number;
    disputeId: string;
  },
): Promise<void> {
  const { organizationId, billingAccountId, amountPaise, disputeId } = params;
  if (amountPaise <= 0) return;

  // Idempotent on the chargeback key. `walletDebit` is NOT keyed on the dispute,
  // but the ledger post below is — so a webhook retry would re-debit the wallet
  // while posting the ledger only once (drift + double-charge). If the
  // chargeback ledger txn already exists, this is a replay: skip all mutations.
  const alreadyPosted = await tx.ledgerTransaction.findUnique({
    where: { idempotencyKey: `chargeback:${disputeId}` },
    select: { id: true },
  });
  if (alreadyPosted) return;

  let recoveredFromWallet = false;
  if (billingAccountId) {
    try {
      await walletDebit(tx, {
        billingAccountId,
        amountPaise,
        reason: "ADJUSTMENT",
        paymentId: params.paymentId,
        notes: `Chargeback recovery: dispute ${disputeId}`,
      });
      recoveredFromWallet = true;
    } catch (err) {
      if (!(err instanceof WalletInsufficientFundsError)) throw err;
      // Insufficient balance — fall through to the receivable path.
    }
  }

  // Balanced counter-post: the gateway deducted the chargeback; recover it from the funder.
  await postLedgerTxn(tx, {
    idempotencyKey: `chargeback:${disputeId}`,
    kind: "REFUND",
    paymentId: params.paymentId,
    postings: [
      {
        account: recoveredFromWallet
          ? { kind: "WALLET", organizationId }
          : { kind: "ORG_RECEIVABLE", organizationId },
        direction: "DEBIT",
        amountPaise,
      },
      {
        account: gatewayCashAccount(),
        direction: "CREDIT",
        amountPaise,
      },
    ],
  });

  await tx.orgAuditLog.create({
    data: {
      organizationId,
      actorOrgMembershipId: null,
      category: "INVOICE",
      action: AUDIT_ACTIONS.INVOICE.INVOICE_REFUNDED,
      description: `Chargeback settled: ${formatCurrencyAmount(amountPaise, "INR")} ${
        recoveredFromWallet ? "debited from wallet" : "booked as receivable"
      }`,
      details: {
        disputeId,
        paymentId: params.paymentId,
        amountPaise,
        recoveredFromWallet,
      } as Prisma.InputJsonValue,
    },
  });
}

/** The booking lines that follow the shares rather than the cash. */
const SHARE_ACCOUNTS: ReadonlySet<LedgerAccountKind> = new Set([
  "EXPERT_PAYABLE",
  "ORG_PAYABLE",
  "PLATFORM_FEE",
]);

export async function applyB2cChargebackReversal(
  tx: Tx,
  params: {
    paymentId: string;
    disputeId: string;
    amountPaise: number;
    /** The sale already reversed by refunds and earlier losses before this one. */
    reversedBeforePaise: number;
    /** The same on the shares, before and after this loss: goodwill reversed none of them. */
    sharesBeforePaise: number;
    sharesAfterPaise: number;
    paymentAmountPaise: number;
  },
): Promise<void> {
  const {
    paymentId,
    disputeId,
    amountPaise,
    reversedBeforePaise,
    sharesBeforePaise,
    sharesAfterPaise,
    paymentAmountPaise,
  } = params;
  // Goodwill this loss makes good: the bank took money that was already given back.
  const coveredPaise = sharesAfterPaise - sharesBeforePaise - amountPaise;
  if ((amountPaise <= 0 && coveredPaise <= 0) || paymentAmountPaise <= 0)
    return;

  // Idempotent: a webhook redelivery re-derives the same key and no-ops.
  const alreadyPosted = await tx.ledgerTransaction.findUnique({
    where: { idempotencyKey: `chargeback:${disputeId}` },
    select: { id: true },
  });
  if (alreadyPosted) return;

  // Mirror the original booking journal. Reading the posted entries (rather than
  // recomputing the split) keeps the reversal correct for every funding mix.
  const booking = await saleJournal(tx, paymentId);
  if (!booking || booking.entries.length === 0) {
    await recordSystemErrorSafe({
      db: tx,
      organizationId: null,
      category: "LEDGER",
      summary: `B2C chargeback ${disputeId}: no booking ledger txn for payment ${paymentId} to reverse`,
      err: new Error("missing booking ledger txn"),
      context: { paymentId, disputeId },
    });
    return;
  }

  // Past the s.34(2) cutoff the GST stays with the government; PLATFORM_FEE absorbs it below.
  const supply = await tx.payment.findUnique({
    where: { id: paymentId },
    select: { createdAt: true, taxAmountPaise: true },
  });
  const gstStays = !!supply && isPastGstCreditNoteCutoff(supply.createdAt);

  // Proportional inverse: flip each leg and take its floored share of the sale
  // reversed after this loss less its share before it, so split losses round as one.
  const scaledTo = (linePaise: number, reversedPaise: number) =>
    (BigInt(linePaise) * BigInt(reversedPaise)) / BigInt(paymentAmountPaise);
  const postings: Posting[] = booking.entries
    .filter((e) => !(gstStays && e.account.kind === "GST_PAYABLE"))
    .map((e): Posting => ({
      account: {
        kind: e.account.kind,
        organizationId: e.account.organizationId,
        expertProfileId: e.account.expertProfileId,
      },
      direction:
        e.direction === "DEBIT" ? ("CREDIT" as const) : ("DEBIT" as const),
      // BigInt division truncates toward zero == Math.floor for these non-negative operands.
      amountPaise: Number(
        SHARE_ACCOUNTS.has(e.account.kind)
          ? scaledTo(e.amountPaise, sharesAfterPaise) -
              scaledTo(e.amountPaise, sharesBeforePaise)
          : scaledTo(e.amountPaise, reversedBeforePaise + amountPaise) -
              scaledTo(e.amountPaise, reversedBeforePaise),
      ),
    }))
    .filter((p) => p.amountPaise > 0);
  if (coveredPaise > 0 && supply) {
    postings.push({
      account: { kind: "PLATFORM_GOODWILL" },
      direction: "CREDIT",
      amountPaise: await goodwillCostPaise(
        tx,
        {
          id: paymentId,
          amountPaise: paymentAmountPaise,
          taxAmountPaise: supply.taxAmountPaise,
          createdAt: supply.createdAt,
        },
        coveredPaise,
      ),
    });
  }

  // Balance the floor residual onto PLATFORM_FEE (the platform absorbs rounding,
  // mirroring refund.ts). residual === 0 for a full chargeback → exact negation.
  let debit = 0;
  let credit = 0;
  for (const p of postings) {
    if (p.direction === "DEBIT") debit += p.amountPaise;
    else credit += p.amountPaise;
  }
  const residual = debit - credit;
  if (residual !== 0) {
    postings.push({
      account: { kind: "PLATFORM_FEE" },
      direction: residual > 0 ? ("CREDIT" as const) : ("DEBIT" as const),
      amountPaise: Math.abs(residual),
    });
  }

  if (postings.length === 0) return;

  await postLedgerTxn(tx, {
    idempotencyKey: `chargeback:${disputeId}`,
    kind: "REFUND",
    paymentId,
    postings,
  });
}

// ============================================================================
// Webhook Event Logging
// ============================================================================

// ============================================================================
// Payout Webhook Handlers
// ============================================================================

/** RazorpayX's status in a payout webhook; a failed write never fails the delivery. */
async function recordWebhookStatus(
  target: GatewayStatusTarget,
  status: string,
): Promise<void> {
  const { default: prismaClient } = await import("@/lib/prisma");
  await recordGatewayPayoutStatus(prismaClient, target, status).catch(
    (err: unknown) =>
      console.warn(`RazorpayX payout status ${status} not recorded`, err),
  );
}

/**
 * Handle RazorpayX payout webhook events.
 *
 * A1+A8 dispatcher: try the OrganizationPayout reconciler first (look up
 * by `gatewayPayoutId`). On hit, route to the org-payout state machine
 * (`markOrgPayoutCompleted` / `markOrgPayoutFailed` / `markOrgPayoutReversed`)
 * which already handles audit log + earnings release + Novu fire.
 *
 * On miss (no matching OrganizationPayout), fall through to the
 * expert-payout path (`handlePayoutWebhook`). The expert path
 * already soft-skips orphan IDs and returns 200 to prevent gateway
 * retry storms.
 *
 * Idempotency: the per-payout helpers themselves only progress rows in
 * the expected source state — duplicate webhook deliveries are a no-op.
 */
export async function handleRazorpayPayoutWebhook(
  eventType: string,
  payoutData: {
    id: string;
    status: string;
    failure_reason?: string;
    utr?: string;
    reference_id?: string;
    /** RazorpayX's reason code and source; the expert rail classifies its failures by it. */
    failure?: GatewayFailure;
  },
): Promise<void> {
  // First: is this an OrganizationPayout? Look up by gatewayPayoutId.
  // Imported lazily to avoid a circular import (org-payout-service ->
  // org-workflows -> ... -> webhooks/utils when it grows).
  const { default: prismaClient } = await import("@/lib/prisma");
  let orgPayout = await prismaClient.organizationPayout.findUnique({
    where: { gatewayPayoutId: payoutData.id },
    select: { id: true, status: true, organizationId: true },
  });

  if (!orgPayout && payoutData.reference_id && isId(payoutData.reference_id)) {
    const candidate = prismaClient.organizationPayout.findFirst
      ? await prismaClient.organizationPayout.findFirst({
          where: { id: payoutData.reference_id, gatewayPayoutId: null },
          select: { id: true, status: true, organizationId: true },
        })
      : await prismaClient.organizationPayout.findUnique({
          where: { id: payoutData.reference_id },
          select: { id: true, status: true, organizationId: true },
        });
    if (candidate) {
      if (prismaClient.organizationPayout.updateMany) {
        const bound = await prismaClient.organizationPayout.updateMany({
          where: { id: candidate.id, gatewayPayoutId: null },
          data: { gatewayPayoutId: payoutData.id },
        });
        if (bound.count > 0) {
          orgPayout = candidate;
        } else {
          orgPayout = await prismaClient.organizationPayout.findUnique({
            where: { gatewayPayoutId: payoutData.id },
            select: { id: true, status: true, organizationId: true },
          });
        }
      } else {
        await prismaClient.organizationPayout.update({
          where: { id: candidate.id },
          data: { gatewayPayoutId: payoutData.id },
        });
        orgPayout = candidate;
      }
    }
  }

  if (orgPayout) {
    await recordWebhookStatus(
      { rail: "org", id: orgPayout.id },
      payoutData.status,
    );
    const {
      markOrgPayoutCompleted,
      markOrgPayoutFailed,
      markOrgPayoutReversed,
    } = await import("@/lib/payments/payouts");

    switch (eventType) {
      case "payout.processed": {
        if (payoutData.utr) {
          await prismaClient.organizationPayout.update({
            where: { id: orgPayout.id },
            data: { gatewayUtr: payoutData.utr },
          });
        }
        await markOrgPayoutCompleted(orgPayout.id);
        break;
      }
      case "payout.cancelled": {
        await markOrgPayoutFailed(
          orgPayout.id,
          payoutData.failure_reason ?? "RazorpayX cancelled",
        );
        break;
      }
      case "payout.failed":
      case "payout.rejected": {
        await markOrgPayoutFailed(
          orgPayout.id,
          payoutData.failure_reason ?? "RazorpayX failure",
        );
        break;
      }
      case "payout.reversed": {
        await markOrgPayoutReversed(
          orgPayout.id,
          payoutData.failure_reason ?? "RazorpayX reversal",
        );
        break;
      }
      case "payout.updated": {
        if (payoutData.utr) {
          await prismaClient.organizationPayout.update({
            where: { id: orgPayout.id },
            data: { gatewayUtr: payoutData.utr },
          });
        }
        if (payoutData.status === "processed") {
          await markOrgPayoutCompleted(orgPayout.id);
        } else if (
          payoutData.status === "failed" ||
          payoutData.status === "rejected" ||
          payoutData.status === "cancelled"
        ) {
          await markOrgPayoutFailed(
            orgPayout.id,
            payoutData.failure_reason ?? `RazorpayX ${payoutData.status}`,
          );
        } else if (payoutData.status === "reversed") {
          await markOrgPayoutReversed(
            orgPayout.id,
            payoutData.failure_reason ?? "RazorpayX reversal",
          );
        }
        console.log(
          `[orgPayoutWebhook] payout.updated for ${orgPayout.id} (utr=${payoutData.utr ? "updated" : "unchanged"})`,
        );
        break;
      }
      default:
        console.log(
          `[orgPayoutWebhook] non-terminal event ${eventType} for ${orgPayout.id} — no-op`,
        );
    }
    console.log(
      `✅ Org payout ${orgPayout.id} (gateway=${payoutData.id}) webhook ${eventType} processed`,
    );
    return;
  }

  // Fall through to the expert-payout path. Map RazorpayX status to
  // our internal enum.
  const statusMap: Record<
    string,
    "PENDING" | "PROCESSING" | "COMPLETED" | "FAILED" | "CANCELLED"
  > = {
    queued: "PENDING",
    pending: "PENDING",
    processing: "PROCESSING",
    processed: "COMPLETED",
    reversed: "FAILED",
    rejected: "FAILED",
    failed: "FAILED",
    cancelled: "CANCELLED",
  };

  const status = statusMap[payoutData.status];

  if (eventType === "payout.reversed" || payoutData.status === "reversed") {
    const { markExpertPayoutReversed } = await import("@/lib/payments/payouts");
    const { wasNoOp, payoutId } = await markExpertPayoutReversed(
      payoutData.id,
      payoutData.failure_reason ?? "RazorpayX reversal",
      payoutData.reference_id,
      payoutData.failure,
    );
    if (!wasNoOp) {
      if (payoutId) {
        await recordWebhookStatus(
          { rail: "expert", id: payoutId },
          payoutData.status,
        );
      }
      console.log(
        `✅ RazorpayX expert payout ${payoutData.id} reversed after completion`,
      );
      return;
    }
  }

  // R-5 — an unknown status keeps the payout as it is instead of downgrading it to PENDING.
  if (!status) {
    // A status the local machine does not map (such as scheduled) is stored on a row already bound to this id.
    await recordWebhookStatus(
      { rail: "expert", providerPayoutId: payoutData.id },
      payoutData.status,
    );
    await reportUnknownPayoutStatus({
      provider: PaymentGateway.RAZORPAY,
      providerPayoutId: payoutData.id,
      status: payoutData.status,
      eventType,
    });
    return;
  }

  // The row the handler matched and bound to this RazorpayX id, or null when the payout is not ours.
  const boundPayoutId = await handlePayoutWebhook(
    PaymentGateway.RAZORPAY,
    payoutData.id,
    status,
    payoutData.failure_reason,
    // UTR — forward the bank reference so a completing expert payout
    // persists it, mirroring the org branch above.
    payoutData.utr,
    payoutData.reference_id,
    payoutData.failure,
  );
  if (boundPayoutId) {
    await recordWebhookStatus(
      { rail: "expert", id: boundPayoutId },
      payoutData.status,
    );
  }

  console.log(
    `✅ RazorpayX expert payout ${payoutData.id} webhook processed: ${status}`,
  );
}
