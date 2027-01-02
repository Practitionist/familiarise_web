/**
 * Canonical Refund Operation (C1)
 *
 * Single entry point for app-initiated refunds. Replaces the ad-hoc
 * inline cascade logic that used to live in
 * `scripts/refunds/cascade-refund-earnings.ts` (which only handled
 * ExpertEarnings and ignored OrganizationEarnings, the wallet,
 * BookingUtilization, PaymentLegs, and clawback).
 *
 * Two consumers:
 *
 *   1. `refundPayment(input)` — app-initiated (admin button, support
 *      tool). Creates the `Refund` row in PROCESSING, runs the cascade,
 *      flips it to SUCCEEDED. Use this when the refund originates inside
 *      the app and you want it gateway-bound + ledgered in one call.
 *
 *   2. `applyRefundCascade(tx, ...)` — gateway-initiated (the
 *      Razorpay webhook → `Refund` row already exists). The cascade
 *      cron in `scripts/refunds/cascade-refund-earnings.ts` calls this
 *      to fan out the side-effects without re-creating the Refund row.
 *
 * Both paths share the same proportional cascade so behaviour is
 * identical regardless of who started it.
 *
 * Cascade scope (all inside one Serializable tx):
 *   - PaymentLeg reversal — per-source side-effects (WALLET credit,
 *     INVOICE_ACCRUAL negative sibling leg or clawback, LICENSE program
 *     restore, CARD/REFERRAL_CREDIT no-op).
 *   - BookingUtilization reversal via `reverseBookingUtilization`.
 *   - ExpertEarnings.refundedSharePaise += proportional.
 *   - OrganizationEarnings.refundedAmountPaise += proportional;
 *     OrganizationPayout clawback when already COMPLETED.
 *   - OrgAuditLog row in PAYOUT category.
 *
 * Proportional rounding: `floor(original * r)` per row, last leg /
 * earnings absorbs the remainder so the sum equals `amountPaise` to
 * the paise.
 */

import {
  askedRefundPaise,
  isGoodwillOwedKey,
} from "@/lib/payments/billing/member-paid-record";
import { answeredRefund } from "@/lib/payments/billing/paid-by-member";
import { noticeReason, refundNote, refundNoticeOverride } from "./refund-cause";
import {
  oweCreditBack,
  overageCreditBackOwed,
  returnMemberShares,
  tellChargesCancelled,
  unpaidMemberCharges,
} from "@/lib/payments/billing/member-charge-return";
import { usesKept } from "@/lib/payments/billing/kept-sessions";
import { moneyOnlyPaise } from "@/lib/booking/plan-advances";
import { saleByValue } from "@/lib/payments/billing/plan-payers-read";
import { settleGivenBackSessions } from "@/lib/payments/billing/removed-sessions";
import { casMiss } from "@/lib/cron/run-counters";
import {
  reportSentryError,
  reportSentryMessage,
} from "@/lib/observability/report";
import prisma, { type PrismaLike, type Tx } from "@/lib/prisma";
import {
  type LedgerAccountKind,
  type PaymentLegSource,
  PaymentStatus,
  Prisma,
  type RefundPurpose,
  RefundStatus,
  PlatformRole,
} from "@prisma/client";
import {
  attemptTrigger,
  notifyRefundProcessed,
  type StagedTrigger,
} from "@/lib/novu";
import { notifyRefundRequested } from "@/lib/novu/service";
import { notificationScope } from "@/lib/novu/workflows";
import { getAppUrl } from "@/lib/url";
import { goHref } from "@/lib/dashboard/go";
import { EMAIL_BUDGET_MS } from "@/lib/email/config";
import {
  MONEY_EMAIL_TYPES,
  prepareRefundProcessedEmail,
  stageRefundProcessedEmail,
} from "@/lib/email/senders/money";
import {
  attemptStaged as attemptStagedEmails,
  type StagedRecipientEmail,
} from "@/lib/email/send-to-recipients";

// Type-only on purpose: the gateway barrel loads lib/payments/core/razorpay,
// whose #1219 guard throws at module load on a TEST key in production. A
// value import here put that throw into every bundle that merely quotes or
// previews a refund (cancel preview, cancel, reject all 500'd on prod). The
// barrel is imported at the single gateway call below instead.
import type { createRefund as createGatewayRefund } from "@/lib/payments";
import {
  GATEWAY_NOT_FOUND,
  isDefinitiveRefundRefusal,
  REFUND_TOO_OLD,
  RefundError,
} from "@/lib/payments/core/types";
import { isBankRefund, isPastRefundWindow } from "@/lib/payments/refund-window";
import { walletCredit } from "@/lib/api/organizations/wallet";
import { reverseBookingUtilization } from "@/lib/api/organizations/program-helpers";
import {
  billedBasesOf,
  lowerBaseAccrualsAfterRefund,
  lowerCreditedBase,
  refundedPartPaise,
  returnWalletBaseDebt,
  type BookingRefundShare,
  GIVEN_BACK_KEY_PREFIX,
} from "@/lib/payments/billing/overage-base-carve";
import {
  lowerOrgCharge,
  type OrgCharge,
  orgChargesOf,
  warnChargesStillBilled,
} from "@/lib/payments/billing/overage-accrual-void";
import { transitionOverage } from "@/lib/payments/billing/overage-transitions";
import { settleCreditedInvoices } from "@/lib/payments/billing/org-invoice-settlement";
import { DISPUTE_INACTIVE_FOR_GATING } from "@/lib/payments/dispute-status";
import { fundingRailForIntent } from "@/lib/payments/funding-rail";
import { withGatewayFacts } from "@/lib/payments/refund-status";
import { refundMetadataSchema } from "@/schemas/refund-metadata";
import { AUDIT_ACTIONS } from "@/lib/enterprise/audit-actions";
import { formatCurrencyAmount } from "@/utils/formatting";
import { gatewayCashAccount } from "@/lib/payments/ledger/gateway-account";
import { postLedgerTxn, type Posting } from "@/lib/payments/ledger/post";
// Late-bound cycle: reversal-engine imports applyRefundCascade from here.
import {
  retireSupersededPlaceholderTx,
  settleAdoptedLateSuccess,
} from "./refund-placeholder";
import { debtKeysOf, GOODWILL_OWED_FIRST, rupees } from "./owed-refund-failure";
import {
  seatIntentOf,
  settleRefundSeatTx,
  storedSeatIntent,
  type SeatDecision,
} from "./refund-seat";
import { releaseHoldAnsweredByRefundTx } from "./seat-share-row";
import { stopPayoutsForRefundTx } from "@/lib/payments/payouts/payment-hold";
import { stampTranchesOnCancel } from "@/lib/booking/mentorship-cycle";
import { stampTrialEarningsOnCancel } from "@/lib/trials/cancellation";
import { generateOrgCreditNoteNumber } from "@/lib/payments/billing/credit-note-numbering";
import { restorePurchaseOrderForCredit } from "@/lib/payments/billing/purchase-order-draw";
import { invoiceVoidedKey } from "@/lib/payments/billing/org-invoice-journal";
import { mintConsumerCreditNote } from "@/lib/payments/billing/consumer-invoice";
import {
  GST_CUTOFF_SELECT,
  isPastConsumerGstCutoff,
} from "@/lib/payments/billing/supply-date";
import {
  COMMERCIAL_CREDIT_NOTE_REASON_PREFIX,
  isPastGstCreditNoteCutoff,
} from "@/lib/compliance/gst-credit-note-cutoff";
import {
  recordSystemEventSafe,
  recordSystemErrorSafe,
} from "@/lib/enterprise/system-events";
import { prorate, sumPaise } from "@/lib/payments/utils/money";
import {
  REFUNDABLE_BALANCE_SELECT,
  owedBalancePaise,
  RETURNED_DISPUTE_WHERE,
} from "@/lib/payments/refundable-balance";
import {
  latestLoss,
  lateRefundMessage,
  raiseLateRefund,
  splitOnSale,
  takenOffPaise,
} from "@/lib/payments/dispute-taken-twice";
import { withSerializableRetry } from "@/lib/db/serializable-retry";
import {
  SESSION_ALREADY_REFUNDED_MESSAGE,
  sessionKeyAlreadyReturned,
} from "@/lib/booking/session-number-refunds";
import {
  hasUnappliedReceipt,
  postUnappliedRefund,
} from "@/lib/payments/ledger/unapplied-receipts";
import { isUniqueViolationOn } from "@/lib/db/unique-violation";
import { reverseCreditsForPayment } from "@/lib/referrals/service";
import { revokeStandaloneSaleEntitlement } from "@/lib/payments/digital-product-entitlement";
import { refundReversalBasis } from "@/lib/payments/ledger/refund-reversal-basis";
import {
  overageCaptureCredits,
  reverseOverageCapture,
} from "@/lib/payments/ledger/overage-capture-reversal";
// Late-bound cycle: refund-owed reaches refundPayment through booking-refund.
import {
  claimOwedMarker,
  clearOwedMarkerSettledBy,
  failRefund,
  type OwedMarkerInput,
} from "./refund-owed";
import { reservedRefundRequest } from "./refund-request";
import { goodwillCostPaise, sharesAfterRefund } from "./goodwill-cost";
import { sessionMissOf } from "./platform-miss";
import { PAYMENT_SHARES_INCLUDE, reverseShares } from "./share-reversal";
import { paysSessionTx, paysTopUpsTx } from "./top-up-attribution";
import {
  type HandSettledOwed,
  type PaidSessionPart,
  type PaidTopUp,
} from "@/schemas/refund-metadata";

import { SETTLEMENT_CURRENCY } from "@/lib/payments/settlement-currency";

// ============================================================================
// Public types
// ============================================================================

export type RefundInput = {
  paymentId: string;
  /** Defaults to full remaining (Payment.amountPaise − sum(existing refunds)). */
  amountPaise?: number;
  reason: string;
  /** Optional customer-facing reason included in customer refund notifications. */
  customerReason?: string;
  /** For audit; staff/admin/customer userId. Optional — gateway-driven
   *  cascades pass null since there's no human actor. */
  initiatedByUserId?: string | null;
  /**
   * #1780 — one refund per logical key (`occ:<occ>:pay:<pay>`,
   * `seat-leave:<participant>`, `series-cancel:<pay>`): a repeat call returns
   * the first refund instead of moving money twice. Refund.dedupeKey is unique.
   */
  dedupeKey?: string;
  /** Razorpay `receipt`: a second refund on the same gateway payment with it is refused. */
  gatewayReceipt?: string;
  /** The caller reports a failed gateway refund itself, once per run, so neither this door nor the gateway client does. */
  failureReportedByCaller?: boolean;
  supportRecommendationId?: string;
  /** The booking seat stays live whatever is returned. */
  keepSeat?: boolean;
  /** The seat stays live while any of the payment is still refundable once this refund settles. */
  keepSeatIfPartial?: boolean;
  /** Answer only the refund already stored under `dedupeKey`; without one, refuse instead of refunding. */
  replayOnly?: boolean;
  /** The refund may end the payment's booking seat: its seat intent is stored, and its settle decides. */
  bookingSeat?: boolean;
  /** The caller's own limit, asked inside the Serializable transaction that writes the refund; a throw writes and sends nothing. */
  assertInTx?: (tx: Tx) => Promise<void>;
} & OwedMarkerInput;

export type RefundResult = {
  refundId: string;
  /** The payment the persisted Refund row belongs to. */
  paymentId: string;
  amountRefundedPaise: number;
  /** Set where the money goes back another way than the payment came in: to the card of the member who paid the booking. */
  rail?: "GATEWAY";
  legsReversed: number;
  expertEarningsReversed: number;
  organizationEarningsReversed: number;
  clawbackInitiated: boolean;
  /** SUCCEEDED = gateway confirmed and the cascade ran; PENDING = the
   * gateway accepted the refund but hasn't settled it — the refund webhook
   * (or the cascadedAt backstop cron) completes it. */
  status: "SUCCEEDED" | "PENDING";
  /** Real gateway refund id (re_xxx / rfnd_xxx / mock_re_xxx). Absent when
   * the gateway accepted but returned no id — the Refund row then keeps its
   * `pending_` placeholder and the reconcile cron owns recovery (release
   * #1014 review: never surface "" as a gateway id). */
  gatewayRefundId?: string;
  /** The owed refund this hand refund settled and cleared. */
  settledOwed?: HandSettledOwed;
  /** The key already had its refund, which this answers: the call moved no money. */
  replayed?: true;
  /** The seat decision stored when the refund settled; absent while it is PENDING or kept no intent. */
  endsSeat?: boolean;
  /** A SUCCEEDED row from before the seat intent was stored, with no decision: a replay decides it. */
  legacySeat?: true;
  /** The access revocation this call's settle wrote when it ended the seat. */
  revocationGeneration?: Date;
};

/** The result fields of a seat decision; nothing when it could not be made. */
const seatFields = (seat: SeatDecision | undefined) =>
  seat
    ? {
        endsSeat: seat.endsSeat,
        ...(seat.revocationGeneration
          ? { revocationGeneration: seat.revocationGeneration }
          : {}),
      }
    : {};

/** What a keyed refund request asks for: its payment, and the amount, purpose and sessions when it names them. */
export type RefundReplayRequest = {
  paymentId: string;
  amountPaise?: number;
  purpose?: RefundPurpose;
  /** The sessions an ops credit return gives back. */
  sessions?: number;
};

/**
 * #1780 — the refund already recorded under `dedupeKey`, as a no-op result.
 * A FAILED or CANCELLED row moved no money, so its key is released for the retry.
 * A key spent on another payment, amount or session count throws {@link RefundKeyReusedError}.
 */
export async function findDedupedRefund(
  dedupeKey: string | undefined,
  request: RefundReplayRequest,
): Promise<RefundResult | null> {
  if (!dedupeKey) return null;
  const row = await prisma.refund.findUnique({
    where: { dedupeKey },
    select: {
      id: true,
      paymentId: true,
      amountPaise: true,
      status: true,
      metadata: true,
      purpose: true,
      endsSeat: true,
    },
  });
  if (!row) return null;
  if (
    row.status === RefundStatus.FAILED ||
    row.status === RefundStatus.CANCELLED
  ) {
    await prisma.refund.updateMany({
      where: { id: row.id, status: row.status },
      data: { dedupeKey: null },
    });
    return null;
  }
  assertRefundReplayMatches(row, request);
  const answer = await answeredRefund(prisma, row);
  const endsSeat = row.endsSeat ?? undefined;
  const legacySeat =
    row.status === RefundStatus.SUCCEEDED &&
    endsSeat === undefined &&
    storedSeatIntent(row.metadata) === undefined;
  return {
    refundId: row.id,
    paymentId: row.paymentId,
    amountRefundedPaise: answer.amountPaise,
    ...(answer.toMember && { rail: "GATEWAY" as const }),
    legsReversed: 0,
    expertEarningsReversed: 0,
    organizationEarningsReversed: 0,
    clawbackInitiated: false,
    status: answer.status === RefundStatus.SUCCEEDED ? "SUCCEEDED" : "PENDING",
    replayed: true,
    ...(endsSeat === undefined ? {} : { endsSeat }),
    ...(legacySeat ? { legacySeat: true as const } : {}),
  };
}

/** A unique violation on Refund.dedupeKey, in either Prisma error shape. */
export function isDedupeKeyConflict(err: unknown): boolean {
  return isUniqueViolationOn(err, "dedupeKey");
}

export class RefundValidationError extends Error {
  constructor(
    message: string,
    public code: string,
    /** Developer detail (ids) the refusal carries beside its plain copy. */
    public detail?: Record<string, unknown>,
  ) {
    super(message);
    this.name = "RefundValidationError";
  }
}

/** A refund key already spent on another payment, amount or session count: never replayed, answered 422. */
export class RefundKeyReusedError extends RefundValidationError {
  readonly httpStatus = 422;
  constructor(request: RefundReplayRequest) {
    super(
      request.sessions === undefined
        ? "This refund key was already used for a different payment or amount. Open the refund again to send a new one."
        : "This refund key was already used for a different payment or number of sessions. Open the return again to send a new one.",
      "IDEMPOTENCY_KEY_REUSED",
      { paymentId: request.paymentId },
    );
    this.name = "RefundKeyReusedError";
  }
}

/** A request priced as a replay whose stored refund is gone: refunding now would send money it never priced. */
export class RefundReplayExpiredError extends RefundValidationError {
  constructor() {
    super(
      "The earlier refund under this key failed. Open the refund again to send a new one.",
      "REFUND_REPLAY_EXPIRED",
    );
    this.name = "RefundReplayExpiredError";
  }
}

const STORED_SESSIONS = refundMetadataSchema.pick({ sessions: true });

/** The sessions a stored credit return gave back; undefined on any other refund. */
function storedSessions(metadata: unknown): number | undefined {
  const parsed = STORED_SESSIONS.safeParse(metadata);
  return parsed.success ? parsed.data.sessions : undefined;
}

/** A stored refund replays only for its own payment and, when the request names them, its own amount, purpose and sessions. */
export function assertRefundReplayMatches(
  stored: {
    paymentId: string;
    amountPaise: number | bigint;
    purpose: RefundPurpose | null;
    metadata: unknown;
  },
  request: RefundReplayRequest,
): void {
  // A credit return that names its sessions replays only the return of that many.
  const sessionsMatch =
    request.sessions === undefined ||
    storedSessions(stored.metadata) === request.sessions;
  if (
    sessionsMatch &&
    stored.paymentId === request.paymentId &&
    (request.amountPaise === undefined ||
      askedRefundPaise(stored) === request.amountPaise) &&
    (request.purpose === undefined || stored.purpose === request.purpose)
  )
    return;
  throw new RefundKeyReusedError(request);
}

/** True when the error is a Prisma unique-constraint violation (P2002). */
function isUniqueViolation(err: unknown): boolean {
  return (
    err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002"
  );
}

/**
 * Report a modelled refund-validation outcome (already-refunded, race-loss,
 * blocked-by-dispute, etc.) for visibility only. Never changes control flow —
 * every call site still throws the same error object right after this.
 */
function reportModelledRefundOutcome(err: RefundValidationError): void {
  reportSentryError(err, {
    subsystem: "payments",
    tags: { feature: "refund" },
    expected: true,
  });
}

/** Gateway rejected or errored on the refund call. The Refund row is kept
 * (PENDING with a `pending_` placeholder, or FAILED when the gateway
 * definitively declined) so the reconcile cron / failed-refund notifier own
 * recovery — callers must NOT retry the gateway themselves. */
export class RefundGatewayError extends Error {
  constructor(
    message: string,
    public code: string,
    public refundRowId: string,
    /**
     * The gateway's own code when it answered with one (FAMILIARISE_WEB-3K:
     * `NO_PAYMENT_FOUND` — the order never captured, so no retry will move
     * money); undefined for a transport fault.
     */
    public gatewayCode?: string,
  ) {
    super(message);
    this.name = "RefundGatewayError";
  }
}

/**
 * True for the three modelled refund outcomes. A caller that records one for
 * follow-up reports it `expected` at `warning` — a refusal that still needs a
 * human, not a fault (FAMILIARISE_WEB-3K).
 */
export function isModelledRefundRefusal(err: unknown): boolean {
  return (
    err instanceof RefundValidationError ||
    err instanceof RefundGatewayError ||
    err instanceof RefundError
  );
}

// ============================================================================
// Orchestrator: app-initiated refund (creates Refund row + cascades)
// ============================================================================

/**
 * App-initiated refund. Creates a new Refund row inside the same
 * Serializable transaction as the cascade so a partial failure rolls
 * the whole thing back (no orphan Refund rows pointing at un-reversed
 * earnings).
 *
 * For gateway-initiated refunds (webhook → Refund already exists), use
 * `applyRefundCascade` directly — it takes the existing refundId.
 */
/**
 * What the bank has taken from a payment through disputes that ended lost,
 * charge-refunded or closed: the recorded deduction where one is stored, the
 * whole disputed amount where none is.
 */
async function disputesReturnedPaise(
  db: Pick<PrismaLike, "dispute">,
  paymentId: string,
): Promise<number> {
  const unrecorded = await db.dispute.aggregate({
    where: { paymentId, ...RETURNED_DISPUTE_WHERE, deductedAmountPaise: null },
    _sum: { amountPaise: true },
  });
  const recorded = await db.dispute.aggregate({
    where: {
      paymentId,
      ...RETURNED_DISPUTE_WHERE,
      deductedAmountPaise: { not: null },
    },
    _sum: { deductedAmountPaise: true },
  });
  // Aggregations bypass the money extension, hence `sumPaise`.
  return (
    sumPaise(unrecorded._sum.amountPaise) +
    sumPaise(recorded._sum.deductedAmountPaise)
  );
}

export async function refundPayment(input: RefundInput): Promise<RefundResult> {
  // #1780 — a key already spent answers with its refund, before any balance check.
  const deduped = await findDedupedRefund(input.dedupeKey, input);
  if (deduped) return deduped;
  if (input.replayOnly) throw new RefundReplayExpiredError();

  // Read payment outside the tx for early validation (cheap read; the
  // Serializable tx re-reads + locks for the actual mutation).
  const payment = await prisma.payment.findUnique({
    where: { id: input.paymentId },
    select: {
      id: true,
      userId: true,
      amountPaise: true,
      paymentStatus: true,
      paymentGateway: true,
      paymentIntent: true,
      gatewayPaymentId: true,
      capturedAt: true,
      createdAt: true,
      organizationId: true,
      refunds: { select: { amountPaise: true, status: true } },
    },
  });

  if (!payment) {
    const err = new RefundValidationError(
      `Payment ${input.paymentId} not found`,
      "PAYMENT_NOT_FOUND",
    );
    reportModelledRefundOutcome(err);
    throw err;
  }
  // Org-funded and credit-funded intents have no gateway money; only
  // refundBookingPayment's in-ledger rails may return them.
  if (fundingRailForIntent(payment.paymentIntent) !== "GATEWAY") {
    const err = new RefundValidationError(
      `Payment ${input.paymentId} is not gateway-funded; refund it through refundBookingPayment`,
      "NOT_A_GATEWAY_PAYMENT",
    );
    reportModelledRefundOutcome(err);
    throw err;
  }
  if (payment.paymentStatus !== PaymentStatus.SUCCEEDED) {
    const err = new RefundValidationError(
      `Payment ${input.paymentId} is not SUCCEEDED (status=${payment.paymentStatus}); cannot refund`,
      "PAYMENT_NOT_SUCCEEDED",
    );
    reportModelledRefundOutcome(err);
    throw err;
  }

  // Sum already-refunded across non-FAILED, non-CANCELLED refunds. A
  // FAILED gateway refund did not move money so it doesn't reduce the
  // refundable balance.
  const refundedSoFar = payment.refunds
    .filter(
      (r) =>
        r.status === RefundStatus.SUCCEEDED ||
        r.status === RefundStatus.PENDING,
    )
    .reduce((acc, r) => acc + r.amountPaise, 0);

  // #785 — also count money already pulled via a lost chargeback on this
  // payment. Two reasons, both correct for ALL payments (org AND B2C), so this
  // is deliberately NOT scoped to organizationId like applyOrgChargeback is:
  //   - org-funded: pairs with applyOrgChargeback so the org isn't debited twice
  //     (refund reversal + chargeback debit) for one reversal.
  //   - B2C: a LOST dispute means the bank already returned the money to the
  //     customer; an app refund on top would return it twice (platform loss).
  // A partial dispute still leaves the un-disputed remainder refundable.
  const chargedBack = await disputesReturnedPaise(prisma, input.paymentId);
  const alreadyRefunded = refundedSoFar + chargedBack;

  const refundable = payment.amountPaise - alreadyRefunded;
  if (refundable <= 0) {
    const err = new RefundValidationError(
      `Payment ${input.paymentId} has no refundable balance (amount=${payment.amountPaise}, ` +
        `refunded=${refundedSoFar}, chargeback-reversed=${chargedBack}); the customer was ` +
        `already made whole — a chargeback returns money via the bank, not an app refund`,
      "ALREADY_FULLY_REFUNDED",
    );
    reportModelledRefundOutcome(err);
    throw err;
  }

  // #1008 — block an app-initiated refund while a dispute is LIVE (non-terminal)
  // on this payment: the gateway may still pull the money via the dispute, so
  // refunding now risks paying the customer twice. Terminal disputes already
  // reduce `refundable` above. Gateway-webhook-driven cascades (applyRefundCascade
  // directly) bypass this — they reflect money the bank already moved.
  const liveDispute = await prisma.dispute.findFirst({
    where: {
      paymentId: input.paymentId,
      status: { notIn: DISPUTE_INACTIVE_FOR_GATING },
    },
    select: { status: true },
  });
  if (liveDispute) {
    const err = new RefundValidationError(
      `Payment ${input.paymentId} has an open dispute (${liveDispute.status}); resolve it before refunding`,
      "REFUND_BLOCKED_BY_DISPUTE",
    );
    reportModelledRefundOutcome(err);
    throw err;
  }

  const requested = input.amountPaise ?? refundable;
  if (requested <= 0) {
    const err = new RefundValidationError(
      `Refund amount must be positive; got ${requested}`,
      "INVALID_AMOUNT",
    );
    reportModelledRefundOutcome(err);
    throw err;
  }
  if (requested > refundable) {
    const err = new RefundValidationError(
      `Refund amount ${requested} exceeds refundable ${refundable} on payment ${input.paymentId}`,
      "AMOUNT_EXCEEDS_REFUNDABLE",
    );
    reportModelledRefundOutcome(err);
    throw err;
  }

  // The gateway barrel is loaded here, BEFORE the reservation. Its module-load
  // guard (#1219) is deterministic, so a throw here must not leave a PENDING
  // placeholder that keeps reducing the refundable balance for the length of
  // the reconciler's grace period.
  const { createRefund } = await import("@/lib/payments");

  // PHASE 1 — reserve. Create the Refund row in PENDING with a `pending_`
  // placeholder id inside a Serializable tx: the balance re-check and the
  // reservation are atomic, so racing refunds can't oversubscribe, and the
  // placeholder is exactly what `reconcile-pending-refunds` recovers if we
  // crash between the gateway call and Phase 3 (the "two-phase refund
  // pattern" that cron documents).
  //
  // Wrapped in withSerializableRetry for the same reason Phase 3b is: this tx
  // deliberately creates a rw-antidependency against the dispute table so SSI
  // aborts a racing lost-chargeback, which means P2034 here is an EXPECTED
  // outcome, not an anomaly. Unwrapped, that surfaced to the caller as a raw
  // Prisma error instead of being retried into the correct answer (either a
  // successful reservation or a typed AMOUNT_EXCEEDS_REFUNDABLE rejection).
  let settledOwed = null as HandSettledOwed | null;
  let paysTopUps = null as PaidTopUp[] | null;
  let paysSession = null as PaidSessionPart | null;
  // A booking-seat refund stores its request's seat intent, which its settle decides from.
  const speedRequested = isPastRefundWindow(
    payment.capturedAt ?? payment.createdAt,
  )
    ? ("optimum" as const)
    : undefined;
  const appMetadata = () => ({
    initiatedByUserId: input.initiatedByUserId ?? null,
    source: "app",
    ...(speedRequested ? { speedRequested } : {}),
    ...(input.gatewayReceipt ? { gatewayReceipt: input.gatewayReceipt } : {}),
    ...(input.bookingSeat ? { seatIntent: seatIntentOf(input) } : {}),
    ...(settledOwed ? { settledOwed } : {}),
    ...(paysTopUps ? { paysTopUps } : {}),
    ...(paysSession ? { paysSession } : {}),
  });
  const reserveRefund = () =>
    withSerializableRetry(() =>
      prisma.$transaction(
        async (tx) => {
          settledOwed = null;
          paysTopUps = null;
          paysSession = null;
          await input.assertInTx?.(tx);
          // Re-derive `refundable` inside the Serializable tx — defends
          // against two refunds racing through the outer read. Must mirror the
          // outer computation EXACTLY (refunds + lost chargebacks): the outer
          // read also nets disputes, and a chargeback can commit between the
          // outer read and here. Reading the dispute table inside this
          // Serializable tx makes SSI abort the loser when a lost-chargeback tx
          // (also Serializable, see handleDisputeUpdated) interleaves — closing
          // the refund×chargeback double-reversal the netting was added to fix.
          const refundsLocked = await tx.refund.findMany({
            where: {
              paymentId: input.paymentId,
              status: { in: [RefundStatus.SUCCEEDED, RefundStatus.PENDING] },
            },
            select: { amountPaise: true },
          });
          const refundedNow = refundsLocked.reduce(
            (a, r) => a + r.amountPaise,
            0,
          );
          const remainingNow =
            payment.amountPaise -
            refundedNow -
            (await disputesReturnedPaise(tx, input.paymentId));
          if (requested > remainingNow) {
            const err = new RefundValidationError(
              `Race-loss: refund amount ${requested} exceeds refundable ${remainingNow} on payment ${input.paymentId}`,
              "AMOUNT_EXCEEDS_REFUNDABLE",
            );
            reportModelledRefundOutcome(err);
            throw err;
          }

          // #1008 — re-check for a live dispute inside the Serializable tx. Reading
          // the dispute table here makes SSI abort the loser when a dispute-status
          // change (handleDisputeUpdated, also Serializable) interleaves between the
          // outer read and this reservation.
          const liveDisputeNow = await tx.dispute.findFirst({
            where: {
              paymentId: input.paymentId,
              status: { notIn: DISPUTE_INACTIVE_FOR_GATING },
            },
            select: { id: true },
          });
          if (liveDisputeNow) {
            const err = new RefundValidationError(
              `Payment ${input.paymentId} has an open dispute; resolve it before refunding`,
              "REFUND_BLOCKED_BY_DISPUTE",
            );
            reportModelledRefundOutcome(err);
            throw err;
          }

          // A class session is refunded once per payment, whichever occurrence's key names it; asked inside this
          // Serializable reservation, so doors racing under different keys cannot both reserve it.
          if (
            input.dedupeKey &&
            (await sessionKeyAlreadyReturned(tx, {
              paymentId: input.paymentId,
              key: input.dedupeKey,
              amountPaise: requested,
              drivesMarker: input.owedMarker?.key === input.dedupeKey,
            }))
          ) {
            const err = new RefundValidationError(
              SESSION_ALREADY_REFUNDED_MESSAGE,
              "SESSION_ALREADY_REFUNDED",
            );
            reportModelledRefundOutcome(err);
            throw err;
          }

          settledOwed = await claimOwedMarker(tx, input.paymentId, input, {
            kind: "amount",
            handPaise: requested,
            refundableBeforePaise: remainingNow,
          });
          // Its shares were already taken back, so it is never sent in one refund with money that takes more.
          if (
            settledOwed &&
            isGoodwillOwedKey(settledOwed.key) &&
            settledOwed.settledPaise < requested
          ) {
            throw new RefundValidationError(
              `${rupees(settledOwed.settledPaise)} the bank refused is still owed on this payment. Refund exactly that first, then the rest.`,
              GOODWILL_OWED_FIRST,
            );
          }
          paysTopUps = await paysTopUpsTx(tx, input.paymentId, input, {
            handPaise: requested,
            settled: settledOwed,
          });
          paysSession = await paysSessionTx(
            tx,
            input.paymentId,
            input.paysSession,
            { handPaise: requested, settled: settledOwed },
          );

          await stopPayoutsForRefundTx(tx, input.paymentId);
          return tx.refund.create({
            data: {
              paymentId: input.paymentId,
              amountPaise: requested,
              reason: input.reason,
              status: RefundStatus.PENDING,
              // Random v4, not newId(): a unique placeholder for the gateway reference.
              refundId: `pending_${globalThis.crypto.randomUUID()}`,
              dedupeKey: input.dedupeKey ?? null,
              // Settling a failed goodwill refund's debt by hand sends that goodwill again.
              purpose:
                settledOwed && isGoodwillOwedKey(settledOwed.key)
                  ? "GOODWILL"
                  : (input.purpose ?? null),
              ...(input.supportRecommendationId
                ? {
                    supportRecommendation: {
                      connect: { id: input.supportRecommendationId },
                    },
                  }
                : {}),
              paymentGateway: payment.paymentGateway,
              metadata: appMetadata() as Prisma.InputJsonValue,
            },
          });
        },
        {
          isolationLevel: Prisma.TransactionIsolationLevel.Serializable,
          maxWait: 10_000,
          timeout: 15_000,
        },
      ),
    );
  let reserved: Awaited<ReturnType<typeof reserveRefund>>;
  try {
    reserved = await reserveRefund();
  } catch (err) {
    // #1780 — a concurrent call with the same key won the unique; it is the refund.
    const winner = isDedupeKeyConflict(err)
      ? await findDedupedRefund(input.dedupeKey, input)
      : null;
    if (winner) return winner;
    throw err;
  }

  // The raise notice: ops (ADMIN/STAFF) learn a refund was raised, before the
  // gateway outcome is known (SUCCEEDED → processed, FAILED → failed follow).
  // Outside the reservation tx and warn-only — never fail the refund itself.
  try {
    // Each recipient gets the refunds queue THEY can open:
    // `/dashboard/admin/*` bounces STAFF to their home, so one payload
    // cannot serve both roles. Grouped by queue — the shared admin queue
    // plus one queue per distinct staff profile — the same shape as
    // support-ticket opsRecipients.
    const ops = await prisma.user.findMany({
      where: { role: { in: [PlatformRole.ADMIN, PlatformRole.STAFF] } },
      select: { id: true, role: true },
    });
    const byQueue = new Map<string, string[]>();
    for (const o of ops) {
      // One back-office tree now (#1842): role picks the queue, and the
      // refunds tab lives in the Money hub (the old refunds page 308s
      // there). Both roles hold refunds.read, so no one is skipped.
      const queue =
        o.role === PlatformRole.ADMIN
          ? "/dashboard/admin/money/refunds"
          : "/dashboard/staff/money/refunds";
      const bucket = byQueue.get(queue);
      if (bucket) bucket.push(o.id);
      else byQueue.set(queue, [o.id]);
    }
    for (const [queue, ids] of byQueue) {
      await notifyRefundRequested(
        ids,
        {
          // A refund inherits the org-ness of the payment it reverses.
          ...notificationScope(payment.organizationId),
          amount: requested,
          currency: SETTLEMENT_CURRENCY,
          ...(input.reason ? { reason: input.reason } : {}),
          dashboardUrl: `${getAppUrl()}${queue}`,
        },
        // One logical refund, one notice: every attempt under a key shares
        // the identity, so a retry's outbox row dedupes onto the first.
        input.dedupeKey ?? reserved.id,
      );
    }
  } catch (notifyError) {
    reportSentryError(notifyError, {
      subsystem: "payments",
      op: "RefundRequestedNotice",
      level: "warning",
      extra: { paymentId: input.paymentId, refundRowId: reserved.id },
    });
  }

  // PHASE 2 — the actual gateway refund (M1: this call was previously
  // missing entirely — refunds were marked SUCCEEDED without the customer's
  // card ever being credited). Runs OUTSIDE any transaction: external I/O
  // must not sit inside a Serializable tx, and an SSI retry must not re-hit
  // the gateway. Mirrors actions/maintenance/freeze-appointments.ts.
  let gateway: Awaited<ReturnType<typeof createGatewayRefund>>;
  try {
    gateway = await createRefund({
      paymentIntentId: payment.paymentIntent,
      capturedPaymentId: payment.gatewayPaymentId,
      ...reservedRefundRequest({
        id: reserved.id,
        amountPaise: requested,
        reason: input.reason,
        gatewayReceipt: input.gatewayReceipt,
        speedRequested,
      }),
      ...(input.failureReportedByCaller
        ? { failureReportedByCaller: true }
        : {}),
    });
  } catch (err) {
    reportSentryError(err, {
      subsystem: "payments",
      tags: { feature: "refund" },
      extra: { paymentId: input.paymentId, refundRowId: reserved.id },
      // A permanent unknown payment is reported once, by the caller's stuck alert.
      expected:
        input.failureReportedByCaller === true ||
        (err instanceof RefundError && err.code === GATEWAY_NOT_FOUND),
    });
    const gatewayError = err instanceof Error ? err.message : String(err);
    // Keeps the seat intent, so the webhook or reconcile settle of an ambiguous refund still decides.
    const metadata = {
      ...appMetadata(),
      gateway_error: gatewayError,
      ...(err instanceof RefundError && err.code === REFUND_TOO_OLD
        ? { refusedForGood: true }
        : {}),
    } as Prisma.InputJsonValue;
    // A definitive refusal created no gateway refund, so the reservation is
    // FAILED now and frees the balance and the key for a retry. Anything
    // ambiguous stays PENDING for the reconcile cron to resolve by lookup.
    const keep = () =>
      prisma.refund.updateMany({
        where: { id: reserved.id, status: RefundStatus.PENDING },
        data: { metadata },
      });
    // Best-effort; the reconcile cron is the backstop.
    await (
      isDefinitiveRefundRefusal(err)
        ? failRefund(reserved.id, (tx) =>
            tx.refund.updateMany({
              where: { id: reserved.id, status: RefundStatus.PENDING },
              data: {
                metadata,
                status: RefundStatus.FAILED,
                failureReason: gatewayError,
                failedAt: new Date(),
              },
            }),
          )
        : keep()
    ).catch(() => undefined);
    throw new RefundGatewayError(
      `Gateway refund failed for payment ${input.paymentId}: ${err instanceof Error ? err.message : String(err)}`,
      "GATEWAY_REFUND_FAILED",
      reserved.id,
      err instanceof RefundError ? err.code : undefined,
    );
  }

  // PHASE 3a — bind the outcome OUTSIDE the cascade tx. If the cascade
  // below fails and rolls back, the row still points at the real gateway
  // refund, so the refund webhook / cascadedAt backstop cron complete it by
  // id — no heuristic amount+time matching needed.
  if (gateway.status === "FAILED") {
    try {
      await failRefund(reserved.id, (tx) =>
        tx.refund.updateMany({
          where: { id: reserved.id, status: RefundStatus.PENDING },
          data: {
            refundId: gateway.refundId || reserved.refundId,
            status: RefundStatus.FAILED,
            failureReason: "Gateway declined the refund",
            failedAt: new Date(),
          },
        }),
      );
    } catch (err) {
      if (!isUniqueViolation(err)) throw err;
      // A gateway event beat us to the real refund id. Keep the placeholder
      // (it still records the decline via the reconciler) and never surface a
      // raw P2002 for a refund whose money state is already correct.
      await failRefund(reserved.id, (tx) =>
        tx.refund.updateMany({
          where: { id: reserved.id, status: RefundStatus.PENDING },
          data: {
            status: RefundStatus.FAILED,
            failureReason: "Gateway declined the refund",
            failedAt: new Date(),
          },
        }),
      ).catch(() => undefined);
    }
    const declineErr = new RefundGatewayError(
      `Gateway declined refund for payment ${input.paymentId}`,
      "GATEWAY_REFUND_DECLINED",
      reserved.id,
    );
    // Declined outcomes reach here as data (gateway.status), never a thrown
    // rejection, so unlike the catch above this had no Sentry trace at all.
    reportSentryError(declineErr, {
      subsystem: "payments",
      tags: { feature: "refund" },
      extra: { paymentId: input.paymentId, refundRowId: reserved.id },
      expected: input.failureReportedByCaller === true,
    });
    throw declineErr;
  }

  // The bind races the gateway's own `refund.created` webhook: Razorpay emits
  // it roughly concurrently with the REST response, and if the webhook's row
  // (keyed on the real gateway id, unique) commits first, our bind dies with
  // P2002 *after* money already moved. Adopt the webhook's row instead of
  // surfacing the raw error — the placeholder is retired and every downstream
  // step (settle cascade, result mapping) targets the surviving row.
  let boundRefundRowId = reserved.id;
  // An adopted webhook row's status, and the seat it decided as it inherited the reservation's intent.
  let adopted: {
    status: RefundStatus;
    seat: SeatDecision;
    settlesLate: boolean;
  } | null = null;
  if (gateway.refundId && gateway.refundId !== reserved.refundId) {
    try {
      await prisma.refund.updateMany({
        where: { id: reserved.id, status: RefundStatus.PENDING },
        data: {
          refundId: gateway.refundId,
          // Merge, not replace: Phase 1's audit keys (initiatedByUserId,
          // source) must survive gateway-id binding when gateway notes arrive.
          metadata: withGatewayFacts(reserved.metadata, gateway),
        },
      });
    } catch (err) {
      if (!isUniqueViolation(err)) throw err;
      const winner = await prisma.refund.findUnique({
        where: { refundId: gateway.refundId },
        select: { id: true, paymentId: true },
      });
      if (!winner || winner.paymentId !== payment.id) {
        // Collision with a row from a different payment would be a genuine
        // integrity fault — rethrow rather than silently adopt it.
        throw err;
      }
      // Retire our placeholder and merge Phase 1 audit keys onto the surviving webhook row.
      if (winner.id === reserved.id) {
        boundRefundRowId = reserved.id;
      } else {
        // The create call's own answer: processed, or still pending (a declined refund never binds here).
        const gatewaySays =
          gateway.status === "SUCCEEDED" ? "processed" : "pending";
        adopted = await withSerializableRetry(() =>
          prisma.$transaction(
            (tx) =>
              retireSupersededPlaceholderTx(
                tx,
                reserved,
                winner.id,
                gatewaySays,
              ),
            { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
          ),
        );
        if (adopted?.settlesLate) {
          await settleAdoptedLateSuccess(winner.id, gateway.refundId);
          adopted = { ...adopted, status: RefundStatus.SUCCEEDED };
        }
        boundRefundRowId = winner.id;
        reportSentryMessage(
          `Refund bind race adopted webhook row ${winner.id} for payment ${input.paymentId}`,
          {
            subsystem: "payments",
            tags: { feature: "refund" },
            extra: {
              placeholderRowId: reserved.id,
              gatewayRefundId: gateway.refundId,
            },
          },
        );
      }
    }
  } else {
    await prisma.refund
      .updateMany({
        where: { id: reserved.id, status: RefundStatus.PENDING },
        data: { metadata: withGatewayFacts(reserved.metadata, gateway) },
      })
      .catch(() => undefined);
  }

  // Still PENDING at the gateway: the webhook or reconcile settle decides the seat.
  if (gateway.status !== "SUCCEEDED") {
    return {
      refundId: boundRefundRowId,
      paymentId: payment.id,
      amountRefundedPaise: requested,
      legsReversed: 0,
      expertEarningsReversed: 0,
      organizationEarningsReversed: 0,
      clawbackInitiated: false,
      // An adopted webhook row may already have settled.
      status:
        adopted?.status === RefundStatus.SUCCEEDED
          ? ("SUCCEEDED" as const)
          : ("PENDING" as const),
      gatewayRefundId: gateway.refundId || undefined,
      ...seatFields(adopted?.seat),
      ...(settledOwed ? { settledOwed } : {}),
    };
  }

  let settled: {
    refundId: string;
    paymentId: string;
    amountRefundedPaise: number;
    legsReversed: number;
    expertEarningsReversed: number;
    organizationEarningsReversed: number;
    clawbackInitiated: boolean;
    status: "SUCCEEDED" | "PENDING";
    gatewayRefundId: string | undefined;
    seat?: SeatDecision;
  };
  let stagedBell: StagedTrigger | null = null;
  let stagedEmails: StagedRecipientEmail[] = [];
  // A hand refund that settled an owed refund is announced by that refund's cause.
  const cause = noticeReason(settledOwed, input.reason);
  const receiptArgs = payment.userId
    ? {
        userId: payment.userId,
        paymentId: payment.id,
        amountPaise: requested,
        currency: SETTLEMENT_CURRENCY,
        reason: cause,
      }
    : null;
  // Rendered before the settling transaction; a failed pre-read renders inside it instead.
  const receipt = receiptArgs
    ? await prepareRefundProcessedEmail(receiptArgs).catch(() => null)
    : null;
  try {
    settled = await withSerializableRetry(() => {
      stagedBell = null;
      stagedEmails = [];
      return prisma.$transaction(
        async (tx) => {
          const settledClaim = await tx.refund.updateMany({
            where: { id: boundRefundRowId, status: RefundStatus.PENDING },
            data: { status: RefundStatus.SUCCEEDED },
          });
          // Another writer settled the row, and its settle decided the seat.
          if (settledClaim.count === 0) {
            casMiss();
            const current = await tx.refund.findUnique({
              where: { id: boundRefundRowId },
              select: { status: true },
            });
            return {
              refundId: boundRefundRowId,
              paymentId: payment.id,
              amountRefundedPaise: requested,
              legsReversed: 0,
              expertEarningsReversed: 0,
              organizationEarningsReversed: 0,
              clawbackInitiated: false,
              status:
                current?.status === RefundStatus.SUCCEEDED
                  ? ("SUCCEEDED" as const)
                  : ("PENDING" as const),
              gatewayRefundId: gateway.refundId || undefined,
            };
          }

          const cascade = await applyRefundCascade(tx, {
            paymentId: input.paymentId,
            refundId: boundRefundRowId,
            amountPaise: requested,
            reason: input.reason,
            initiatedByUserId: input.initiatedByUserId ?? null,
          });

          // Runs after SUCCEEDED transition so cumulative SUCCEEDED refund sum includes this row.
          const restoredCredits = await reverseCreditsForPayment(
            input.paymentId,
            tx,
            requested,
            payment.amountPaise,
            boundRefundRowId,
          );
          if (restoredCredits > 0) {
            console.log(
              `🔄 Restored ${restoredCredits} referral credits for app-initiated refund on payment ${input.paymentId}`,
            );
          }
          const seat = await settleRefundSeatTx(tx, boundRefundRowId, {
            actorUserId: input.initiatedByUserId,
          });

          if (receiptArgs) {
            const bell = await notifyRefundProcessed(
              receiptArgs.userId,
              {
                ...notificationScope(payment.organizationId),
                refundRowId: boundRefundRowId,
                amount: requested,
                currency: SETTLEMENT_CURRENCY,
                note: refundNote(cause, requested, seat.bookingOver),
                ...(input.customerReason
                  ? { reason: input.customerReason }
                  : {}),
                dashboardUrl: `${getAppUrl()}${goHref("client", "payments")}`,
              },
              {
                tx,
                entityRef: `payment:${payment.id}`,
                required: refundNoticeOverride(cause, receiptArgs.userId),
              },
            );
            stagedBell = bell?.staged ?? null;
            stagedEmails = await stageRefundProcessedEmail(
              tx,
              { ...receiptArgs, bookingOver: seat.bookingOver },
              // The receipt rendered ahead does not know the refund ended the booking.
              seat.bookingOver ? null : receipt,
            );
          }

          return {
            refundId: boundRefundRowId,
            paymentId: payment.id,
            amountRefundedPaise: requested,
            ...cascade,
            status: "SUCCEEDED" as const,
            gatewayRefundId: gateway.refundId || undefined,
            seat,
          };
        },
        {
          isolationLevel: Prisma.TransactionIsolationLevel.Serializable,
          maxWait: 10_000,
          timeout: 15_000,
        },
      );
    });
  } catch (err) {
    if (!isUniqueViolation(err)) throw err;
    stagedBell = null;
    stagedEmails = [];
    reportSentryError(err, { subsystem: "payments", expected: true });
    const current = await prisma.refund.findUnique({
      where: { id: boundRefundRowId },
      select: { status: true },
    });
    settled = {
      refundId: boundRefundRowId,
      paymentId: payment.id,
      amountRefundedPaise: requested,
      legsReversed: 0,
      expertEarningsReversed: 0,
      organizationEarningsReversed: 0,
      clawbackInitiated: false,
      status:
        current?.status === RefundStatus.SUCCEEDED
          ? ("SUCCEEDED" as const)
          : ("PENDING" as const),
      gatewayRefundId: gateway.refundId || undefined,
    };
  }

  await Promise.allSettled([
    ...(stagedBell ? [attemptTrigger(stagedBell)] : []),
    attemptStagedEmails(
      stagedEmails,
      MONEY_EMAIL_TYPES.REFUND_PROCESSED,
      EMAIL_BUDGET_MS.REQUEST,
    ),
  ]);

  const { seat, ...rest } = settled;
  return {
    ...rest,
    ...seatFields(seat ?? adopted?.seat),
    ...(settledOwed ? { settledOwed } : {}),
  };
}

// ============================================================================
// Inner cascade: shared by app + webhook flows
// ============================================================================

export type ApplyRefundCascadeInput = {
  paymentId: string;
  refundId: string;
  amountPaise: number;
  reason: string;
  initiatedByUserId?: string | null;
};

export type ApplyRefundCascadeResult = {
  legsReversed: number;
  expertEarningsReversed: number;
  organizationEarningsReversed: number;
  clawbackInitiated: boolean;
};

/**
 * Inner cascade — runs steps 4–8 of the refund operation against an
 * already-existing Refund row. Caller must pass a transaction client;
 * the cascade itself has no `prisma.$transaction` wrapper because it is
 * meant to compose with the caller's tx (Serializable required for
 * race-safety).
 */
export async function applyRefundCascade(
  tx: Tx,
  rawInput: ApplyRefundCascadeInput,
): Promise<ApplyRefundCascadeResult> {
  // #776 — atomic idempotency claim. Exactly one caller flips `cascadedAt`
  // null→now; an overlapping gateway-webhook + backstop-cron (or a redelivery)
  // sees count===0 and no-ops. The row lock on this conditional update serializes
  // concurrent claimers under any isolation, so the cascade — wallet credit, leg
  // reversal, earnings increments, clawback — never double-applies. If the cascade
  // throws below, the whole tx rolls back and the claim reverts for a clean retry.
  const claim = await tx.refund.updateMany({
    where: { id: rawInput.refundId, cascadedAt: null },
    data: { cascadedAt: new Date() },
  });
  if (claim.count === 0) {
    casMiss();
    // Idempotency short-circuit — the system working as designed (a
    // redelivered webhook or a racing cron lost the claim). Reported for
    // volume/pattern visibility only.
    reportSentryMessage("Refund cascade idempotency short-circuit", {
      subsystem: "payments",
      tags: { feature: "refund" },
      expected: true,
      extra: { refundId: rawInput.refundId, paymentId: rawInput.paymentId },
    });
    return {
      legsReversed: 0,
      expertEarningsReversed: 0,
      organizationEarningsReversed: 0,
      clawbackInitiated: false,
    };
  }

  await stopPayoutsForRefundTx(tx, rawInput.paymentId);
  const payment = await tx.payment.findUniqueOrThrow({
    where: { id: rawInput.paymentId },
    include: cascadePaymentInclude(),
  });
  const refundRow = payment.refunds.find((r) => r.id === rawInput.refundId);
  // The refund its owed marker waited on has settled, whoever settled it.
  if (payment.refundOwedKey) {
    await clearOwedMarkerSettledBy(
      tx,
      payment.id,
      refundRow ? debtKeysOf(refundRow) : [],
    );
  }
  const reversed = await reverseSettledRefund(tx, rawInput, payment, refundRow);
  await releaseHoldAnsweredByRefundTx(
    tx,
    payment.id,
    refundRow?.dedupeKey ?? null,
  );
  await settleCreditedInvoices(tx, payment.organizationId);
  return reversed;
}

/** What the cascade reads of the payment, once for every step; built when called, since the shares' include is in an import cycle. */
const cascadePaymentInclude = () =>
  ({
    legs: { orderBy: { createdAt: "asc" } },
    ...PAYMENT_SHARES_INCLUDE,
    bookingUtilization: true,
    consumerInvoice: GST_CUTOFF_SELECT.consumerInvoice,
    appointment: {
      select: {
        mentorship: { select: { status: true } },
        trial: { select: { status: true } },
      },
    },
    // Every refund and dispute, so the reversal is capped by what is already off the sale.
    refunds: {
      select: {
        id: true,
        refundId: true,
        amountPaise: true,
        status: true,
        cascadedAt: true,
        deletedAt: true,
        dedupeKey: true,
        metadata: true,
        purpose: true,
        supportRecommendation: { select: { sessionsRemoved: true } },
      },
    },
    disputes: {
      select: {
        ...REFUNDABLE_BALANCE_SELECT.disputes.select,
        id: true,
        disputeId: true,
        decidedAt: true,
      },
    },
  }) satisfies Prisma.PaymentInclude;
type CascadePayment = Prisma.Result<
  Tx["payment"],
  { include: ReturnType<typeof cascadePaymentInclude> },
  "findUniqueOrThrow"
>;

/** A refund that ends a booking nothing more is owed on: all of its engagements and extra charges go back. */
async function reverseWholeUtilization(
  tx: Tx,
  paymentId: string,
  refund: { refundId: string; reason: string },
): Promise<void> {
  const returned = await returnOrgCharges(tx, paymentId, {
    refundId: refund.refundId,
    beforePaise: 1,
    afterPaise: 0,
  });
  await reverseBookingUtilization(tx, {
    paymentId,
    reason: refund.reason,
    orgChargesReturned: true,
  });
  await transitionOverage(
    tx,
    { id: { in: [...returned] } },
    "REVERSED",
    { reversedAt: new Date() },
    { fromIn: ["CHARGED"] },
  );
}

/** The claimed refund's reversals, from the payment as the cascade read it: legs, engagements, shares, tax and journal. */
async function reverseSettledRefund(
  tx: Tx,
  rawInput: ApplyRefundCascadeInput,
  payment: CascadePayment,
  refundRow: CascadePayment["refunds"][number] | undefined,
): Promise<ApplyRefundCascadeResult> {
  let input = rawInput;
  // The cascade reverses only what the payment's settled facts (cascaded refunds,
  // settled losses) have left of the sale; wallet credit, the *_REVERSAL legs, the
  // `refund:<id>` journal and the org credit note all consume the clamped figure.
  const takenBeforePaise = takenOffPaise(payment, {
    refundRowId: rawInput.refundId,
  });
  const { appliedPaise: remaining, takenTwicePaise } = splitOnSale(
    payment.amountPaise,
    takenBeforePaise,
    rawInput.amountPaise,
  );
  if (takenTwicePaise > 0) {
    input = { ...rawInput, amountPaise: remaining };
    // A refund the gateway paid after a loss took the rest: the customer has the excess twice.
    const loss = latestLoss(payment.disputes);
    if (loss) {
      const gatewayRefundId = payment.refunds.find(
        (r) => r.id === rawInput.refundId,
      )?.refundId;
      const refundId =
        gatewayRefundId && !gatewayRefundId.startsWith("pending_")
          ? gatewayRefundId
          : rawInput.refundId;
      await raiseLateRefund(tx, {
        disputeRowId: loss.id,
        disputeId: loss.disputeId,
        paymentId: payment.id,
        refundId,
        takenTwicePaise,
        message: lateRefundMessage(loss.disputeId, refundId, takenTwicePaise),
      });
    }
    await recordSystemEventSafe({
      db: tx,
      organizationId: payment.organizationId ?? null,
      category: "PAYMENT",
      severity: "WARN",
      message: `REFUND_CASCADE_CLAMPED: refund ${rawInput.refundId} asked ${rawInput.amountPaise}p, cascade reversed ${remaining}p`,
      context: {
        paymentId: payment.id,
        refundId: rawInput.refundId,
        requestedPaise: rawInput.amountPaise,
        reversedPaise: remaining,
      },
    });
    reportSentryMessage("REFUND_CASCADE_CLAMPED", {
      subsystem: "payments",
      expected: true,
      level: "warning",
      extra: {
        paymentId: payment.id,
        refundId: rawInput.refundId,
        requestedPaise: rawInput.amountPaise,
        reversedPaise: remaining,
      },
    });
  }

  // This refund completes the payment when it and the SUCCEEDED refunds already
  // cascaded reach the amount; an uncascaded refund has not reversed anything yet.
  const otherCascadedPaise = payment.refunds
    .filter(
      (r) =>
        r.id !== rawInput.refundId &&
        r.status === RefundStatus.SUCCEEDED &&
        r.cascadedAt !== null &&
        r.deletedAt === null,
    )
    .reduce((sum, r) => sum + r.amountPaise, 0);
  const completesFullRefund =
    otherCascadedPaise + input.amountPaise >= payment.amountPaise;

  // A full refund of a standalone sale revokes its entitlement; a partial goodwill refund keeps access.
  if (payment.appointmentId === null && completesFullRefund) {
    await revokeStandaloneSaleEntitlement(tx, payment);
  }

  if (payment.amountPaise <= 0 || input.amountPaise <= 0) {
    // Zero-amount payments (LICENSE-only) have no money to refund, and a
    // cascade clamped to zero (#1582 C-P0-03: every rupee already returned or
    // charged back) must write nothing — a 0 reversal leg trips the
    // `reversal < 0` trigger and the journal rejects a 0 entry, which would
    // fail the tx at COMMIT and leave the refund re-cascading forever.
    // Still reverse the booking utilization so the seat returns.
    if (payment.bookingUtilization) {
      await reverseWholeUtilization(tx, payment.id, input);
    }
    return {
      legsReversed: 0,
      expertEarningsReversed: 0,
      organizationEarningsReversed: 0,
      clawbackInitiated: false,
    };
  }

  // A parked capture never booked revenue, GST, earnings or an invoice, so its
  // refund only returns the cash from UNAPPLIED_RECEIPTS.
  if (
    payment.earnings.length === 0 &&
    payment.organizationEarnings.length === 0 &&
    (await hasUnappliedReceipt(tx, payment.id))
  ) {
    await postUnappliedRefund(tx, {
      paymentId: payment.id,
      refundId: input.refundId,
      amountPaise: input.amountPaise,
      byBank: isBankRefund(refundRow?.refundId),
    });
    if (payment.bookingUtilization) {
      await reverseWholeUtilization(tx, payment.id, input);
    }
    return {
      legsReversed: 0,
      expertEarningsReversed: 0,
      organizationEarningsReversed: 0,
      clawbackInitiated: false,
    };
  }

  const isGoodwill = refundRow?.purpose === "GOODWILL";
  // A mentorship returns whole sessions, each to whoever paid for it, so its other charges take no share of the refund.
  const ofSessions = !!payment.appointment?.mentorship && !completesFullRefund;
  if (ofSessions && !isGoodwill && payment.appointmentId) {
    await settleGivenBackSessions(tx, payment.appointmentId);
  }
  const byValue = ofSessions ? await saleByValue(tx, payment) : null;

  const proportion = (original: number): number =>
    prorate(original, input.amountPaise, payment.amountPaise);
  // The sale reversed once this refund lands, with the earlier refunds and losses, so split events round as one.
  const reversedAfterPaise =
    Math.min(payment.amountPaise, takenBeforePaise) + input.amountPaise;

  // -----------------------------------------------------------------------
  // Step 4: Reverse PaymentLegs proportionally with last-leg-absorbs-remainder.
  // -----------------------------------------------------------------------
  let legsReversed = 0;
  // #835 follow-up — captured from walletCredit so Step 9's WALLET ledger
  // posting attributes to the same org as the wallet balance and audit row
  // (payment.organizationId is null on org-wallet-funded B2C payments).
  let walletOwnerOrgId: string | null = null;
  // legAmounts holds only positive legs — LICENSE/zero-value legs are excluded
  // here so they never skew the proportional split.
  const positiveLegs = payment.legs.filter((l) => l.amountPaise > 0);
  const totalPositivePaise = positiveLegs.reduce(
    (sum, l) => sum + l.amountPaise,
    0,
  );
  const eligibleLegs =
    totalPositivePaise > payment.amountPaise
      ? positiveLegs.filter((l) => l.source !== "REFERRAL_CREDIT")
      : positiveLegs;

  /** What earlier refunds left of an accrual leg; a charge taken off it since can leave it less than its share. */
  const unreversedOn = ({
    source,
    amountPaise,
  }: (typeof payment.legs)[number]): number => {
    if (source !== "INVOICE_ACCRUAL" && source !== "OVERAGE_INVOICE_ACCRUAL") {
      return Number.POSITIVE_INFINITY;
    }
    const reversal = payment.legs.find(
      (leg) => leg.source === `${source}_REVERSAL`,
    );
    return amountPaise + (reversal?.amountPaise ?? 0);
  };
  const legAmounts: Array<{
    leg: (typeof payment.legs)[number];
    reverse: number;
  }> = eligibleLegs.map((leg) => ({
    leg,
    reverse: Math.min(proportion(leg.amountPaise), unreversedOn(leg)),
  }));

  let unassignedPaise =
    input.amountPaise - legAmounts.reduce((a, l) => a + l.reverse, 0);
  // The last leg takes the remainder, up to what it has left; an earlier one takes what is over that.
  for (const entry of [...legAmounts].reverse()) {
    const takenPaise = Math.min(
      unassignedPaise,
      unreversedOn(entry.leg) - entry.reverse,
    );
    entry.reverse += takenPaise;
    unassignedPaise -= takenPaise;
  }

  const linkedOrgInvoice = payment.billableToOrgInvoiceId
    ? await tx.organizationInvoice.findUnique({
        where: { id: payment.billableToOrgInvoiceId },
        select: { status: true, issuedAt: true },
      })
    : null;
  // A forgiven void already wrote this booking's receivable and GST off.
  const forgivenInvoice =
    linkedOrgInvoice?.status === "VOID" && payment.billableToOrgInvoiceId
      ? (await tx.ledgerTransaction.findUnique({
          where: {
            idempotencyKey: invoiceVoidedKey(payment.billableToOrgInvoiceId),
          },
          select: { id: true },
        })) !== null
      : false;

  for (const { leg, reverse } of legAmounts) {
    if (reverse <= 0) continue;
    legsReversed++;

    switch (leg.source) {
      case "WALLET": {
        // Credit the wallet back. `walletCredit` requires a
        // BillingAccount on the payment — checkout always sets one for
        // WALLET-funded payments.
        if (!payment.billingAccountId) {
          throw new Error(
            `Payment ${payment.id} has WALLET leg ${leg.id} but no billingAccountId; cannot credit refund`,
          );
        }
        const credit = await walletCredit(tx, {
          billingAccountId: payment.billingAccountId,
          amountPaise: reverse,
          reason: "REFUND",
          paymentId: payment.id,
          notes: `Refund cascade: ${input.reason}`,
        });
        walletOwnerOrgId = credit.ownerOrgId;

        // #835 — the org's wallet just lost money to a consumer refund;
        // surface it on the org audit feed at the funding level. The
        // billing account's owner org is the fallback because a B2C
        // booking funded by an org wallet may carry no organizationId on
        // the Payment row itself — that was the invisible path.
        await tx.orgAuditLog.create({
          data: {
            organizationId: payment.organizationId ?? credit.ownerOrgId,
            actorOrgMembershipId: null,
            category: "WALLET",
            action: AUDIT_ACTIONS.WALLET.WALLET_REFUND,
            description: `Refund of ${formatCurrencyAmount(reverse, "INR")} credited back to the organisation wallet`,
            details: {
              paymentId: payment.id,
              refundId: input.refundId,
              legId: leg.id,
              amountPaise: reverse,
              balanceAfterPaise: credit.balanceAfter,
              reason: input.reason,
              initiatedByUserId: input.initiatedByUserId ?? null,
            } as Prisma.InputJsonValue,
          },
        });
        break;
      }

      case "INVOICE_ACCRUAL":
      case "OVERAGE_INVOICE_ACCRUAL": {
        const alreadyBilled = linkedOrgInvoice?.status === "PAID";
        if (!alreadyBilled) {
          const reversalSource =
            leg.source === "INVOICE_ACCRUAL"
              ? ("INVOICE_ACCRUAL_REVERSAL" as const)
              : ("OVERAGE_INVOICE_ACCRUAL_REVERSAL" as const);
          await tx.paymentLeg.upsert({
            where: {
              paymentId_source: {
                paymentId: payment.id,
                source: reversalSource,
              },
            },
            create: {
              paymentId: payment.id,
              source: reversalSource,
              amountPaise: -reverse,
              sourceRef: leg.sourceRef,
            },
            update: { amountPaise: { decrement: reverse } },
          });
        }
        // else: clawback handled below in OrganizationEarnings step.
        break;
      }

      case "LICENSE": {
        // Restore engagements on the program assignment. The booking
        // utilization handles the engagementsUsed counter +
        // UsageLedgerEntry, so we just defer to it (called once at the
        // end of step 5, not per leg).
        break;
      }

      case "CARD":
      case "REFERRAL_CREDIT": {
        // CARD: gateway handles the actual money via the Refund row.
        // REFERRAL_CREDIT: restoration is not part of this cascade because it
        // must run after the Refund row reads SUCCEEDED (it targets the
        // cumulative SUCCEEDED refund total). Both settle paths now call
        // reverseCreditsForPayment right after that update — the webhook in
        // app/api/webhooks/utils.ts and the app path at the end of Phase 3b —
        // and the function is re-entrant, so whichever runs second is a no-op.
        // This closes the #B20 gap where app-initiated refunds restored
        // nothing at all.
        break;
      }

      case "INVOICE_ACCRUAL_REVERSAL":
      case "OVERAGE_INVOICE_ACCRUAL_REVERSAL": {
        // Unreachable: reversal legs are negative and legAmounts filters
        // on amountPaise > 0. Cases exist for switch exhaustiveness.
        break;
      }

      default: {
        // Exhaustive — adding a new PaymentLegSource without updating
        // this switch is a compile-time error.
        const _exhaustive: never = leg.source;
        throw new Error(`Unhandled PaymentLegSource: ${String(_exhaustive)}`);
      }
    }
  }

  // -----------------------------------------------------------------------
  // Step 5: BookingUtilization reversal (proportional engagements).
  // -----------------------------------------------------------------------
  // Goodwill is the platform's gift to the payer: the shares and the organisation's own extra charges stay.
  const onShares = refundRow
    ? sharesAfterRefund(payment, refundRow, {
        paise: input.amountPaise,
        completes: completesFullRefund,
      })
    : {
        beforePaise: Math.min(payment.amountPaise, takenBeforePaise),
        reversedPaise: reversedAfterPaise,
        coveredPaise: 0,
      };
  // The organisation's extra charges this refund finished returning, whichever invoice bills them.
  let returnedCharges = new Set<string>();
  if (payment.bookingUtilization) {
    const beforePaise =
      payment.amountPaise - Math.min(payment.amountPaise, takenBeforePaise);
    const share: BookingRefundShare = {
      refundId: input.refundId,
      beforePaise,
      afterPaise: beforePaise - input.amountPaise,
    };
    const paidFrom = (source: PaymentLegSource) =>
      payment.legs.some((leg) => leg.source === source);
    if (!ofSessions && paidFrom("INVOICE_ACCRUAL") && payment.organizationId) {
      await creditBilledBases(tx, payment.id, payment.organizationId, share);
    }
    if (!ofSessions && paidFrom("WALLET") && payment.billingAccountId) {
      await returnWalletBaseDebt(
        tx,
        { id: payment.id, billingAccountId: payment.billingAccountId },
        share,
        isGoodwill ? "PLATFORM_GOODWILL" : "PLATFORM_FEE",
      );
    }
    if (!ofSessions) {
      returnedCharges = await returnOrgCharges(tx, payment.id, {
        refundId: input.refundId,
        beforePaise: payment.amountPaise - onShares.beforePaise,
        afterPaise: payment.amountPaise - onShares.reversedPaise,
      });
    }
    const cancelled = completesFullRefund
      ? await unpaidMemberCharges(tx, payment.id)
      : [];
    // The sessions a refund of a mentorship names, or its close returns, gave their uses back above.
    const namesSessions =
      ofSessions &&
      !isGoodwill &&
      (!refundRow || moneyOnlyPaise(refundRow) === 0);
    if (!namesSessions) {
      // Of the whole sale, so that uses returned with a member's own payment count on both sides.
      const ofSale = byValue?.valueOf ?? ((paise: number) => paise);
      const soldReturnedPaise = ofSale(reversedAfterPaise);
      const returnedBeforePaise = ofSale(
        reversedAfterPaise - input.amountPaise,
      );
      // A refund of part of the price leaves the sessions held, or cancelled too late, in the limit.
      const { fullyReversed } = await reverseBookingUtilization(tx, {
        paymentId: payment.id,
        reason: input.reason,
        refundRatio: {
          refundAmountPaise: soldReturnedPaise - returnedBeforePaise,
          paymentAmountPaise: byValue?.salePaise ?? payment.amountPaise,
          refundedBeforePaise: returnedBeforePaise,
        },
        kept: completesFullRefund
          ? undefined
          : await usesKept(tx, payment.id, reversedAfterPaise),
        orgChargesReturned: true,
        completesRefund: completesFullRefund,
      });
      // A full reversal has already taken every unbilled base off.
      if (!fullyReversed && !ofSessions) {
        await lowerBaseAccrualsAfterRefund(tx, payment.id);
      }
    }
    if (completesFullRefund) {
      await tellChargesCancelled(tx, cancelled);
    } else if (!ofSessions) {
      await returnMemberShares(tx, payment.id, {
        beforePaise: payment.amountPaise - onShares.beforePaise,
        afterPaise: payment.amountPaise - onShares.reversedPaise,
      });
    }
  }

  // -----------------------------------------------------------------------
  // Steps 6 and 7: the experts' and the host organisations' shares. Goodwill takes none of them.
  // -----------------------------------------------------------------------
  if (onShares.coveredPaise > 0) {
    await tx.payment.update({
      where: { id: payment.id },
      data: { goodwillCoveredPaise: { increment: onShares.coveredPaise } },
    });
  }
  const {
    appliedByEarning,
    appliedByOrgEarning,
    expertEarningsReversed,
    organizationEarningsReversed,
    clawbackInitiated,
    orgClawbackAudited,
  } = await reverseShares(tx, payment, onShares.reversedPaise, {
    source: { cause: "REFUND", refundId: input.refundId },
    refundId: input.refundId,
    key: input.refundId,
    amountPaise: input.amountPaise,
    reason: input.reason,
    initiatedByUserId: input.initiatedByUserId,
    miss: await sessionMissOf(tx, payment.id, refundRow?.dedupeKey),
    byValue,
  });

  // -----------------------------------------------------------------------
  // Step 7.5 (#776 / #778 §D): mint a GST credit note for the invoiced portion.
  // Extracted to `mintRefundCreditNote` so the gateway-refund webhook path
  // (which bypasses this cascade) can mint the same artifact — credit-note
  // issuance is a self-contained, idempotent piece, unlike earnings/TDS/leg
  // reversal. Idempotent on refundId, so calling it from both paths (or a cron
  // retry) is safe.
  // -----------------------------------------------------------------------
  const cascadeNow = new Date();
  const basis = await refundReversalBasis(
    tx,
    payment.id,
    proportion,
    completesFullRefund,
    byValue?.forMembers,
  );
  // GST's part of the sale reversed once this refund lands, less what refunds and losses already reversed.
  const taxPaise = payment.taxAmountPaise ?? 0;
  const gstShare = Math.max(
    0,
    (byValue?.gstOf(reversedAfterPaise, taxPaise) ??
      prorate(taxPaise, reversedAfterPaise, payment.amountPaise)) -
      basis.gstReversedPaise,
  );
  const refundCreditNote = await mintRefundCreditNote(tx, {
    paymentId: payment.id,
    refundId: input.refundId,
    amountPaise: input.amountPaise,
    reason: input.reason,
    now: cascadeNow,
    ...(byValue && { taxPaise: Math.min(gstShare, input.amountPaise) }),
  });

  // #1365 — the B2C sibling: a personal buyer's invoice is reversed by its own
  // s.34 credit note on the platform series, never by deleting the invoice.
  await mintConsumerCreditNote(tx, {
    paymentId: payment.id,
    refundId: input.refundId,
    amountPaise: input.amountPaise,
    reason: input.reason,
    now: cascadeNow,
  });

  // -----------------------------------------------------------------------
  // Step 7.6 (#715/#716): credit-back for an ALREADY-CHARGED overage on full
  // refund. reverseBookingUtilization only cancels UNCOLLECTED overages; a
  // CHARGED one moved real money. Only the refund that completes the full
  // refund credits them back; an earlier partial refund leaves them standing.
  //   CHARGE_ORG   — the marginal rode inside this payment.amount and its
  //                  invoice was paid, so the credit note above returns it;
  //                  flip the event once the CN is actually minted. One on a
  //                  payment of its own flips once it was returned in Step 5.
  //   CHARGE_MEMBER — the marginal was a SEPARATE side-payment; this cascade
  //                  stamps it refund-owed; retryRefundsOwed refunds it, and
  //                  that refund's own cascade flips its event.
  // -----------------------------------------------------------------------
  if (payment.bookingUtilization && completesFullRefund) {
    // One CHARGED event per over-cap batch; each is credited back on its own.
    const chargedEvents = await tx.overageEvent.findMany({
      where: {
        bookingUtilizationId: payment.bookingUtilization.id,
        chargeStatus: "CHARGED",
      },
      select: {
        id: true,
        overageBehavior: true,
        paymentId: true,
        invoiceLineItemId: true,
        payment: {
          select: { amountPaise: true, ...REFUNDABLE_BALANCE_SELECT },
        },
      },
      orderBy: { createdAt: "asc" },
      relationLoadStrategy: "join",
    });
    for (const charged of chargedEvents) {
      // The wallet rail collected a CHARGE_ORG marginal inside this payment's
      // WALLET debit, which the leg reversal above has already credited back.
      const walletCollected =
        charged.paymentId === payment.id && charged.invoiceLineItemId === null;
      const onOwnPayment =
        charged.paymentId !== null && charged.paymentId !== payment.id;
      if (
        charged.overageBehavior === "CHARGE_ORG" &&
        (onOwnPayment
          ? returnedCharges.has(charged.id)
          : refundCreditNote.creditNoteId || walletCollected)
      ) {
        await transitionOverage(
          tx,
          { id: charged.id },
          "REVERSED",
          { reversedAt: new Date() },
          { fromIn: ["CHARGED"] },
        );
      } else if (
        charged.overageBehavior === "CHARGE_MEMBER" &&
        charged.paymentId
      ) {
        // The bank already took all of it back, so no refund is left to flip it.
        const own = charged.payment;
        if (own && owedBalancePaise(own.amountPaise, own) <= 0) {
          await transitionOverage(
            tx,
            { id: charged.id },
            "REVERSED",
            { reversedAt: new Date() },
            { fromIn: ["CHARGED"] },
          );
          continue;
        }
        await oweCreditBack(
          tx,
          overageCreditBackOwed(
            payment.id,
            charged.paymentId,
            `overage credit-back — parent booking ${payment.id} refunded`,
          ),
        );
      }
    }
  }

  // A CHARGE_MEMBER side-payment refunding ITSELF (whether via the credit-back
  // above or a direct refund) flips its own event. Keyed by paymentId —
  // side-charges carry no bookingUtilization, so the branch above misses them.
  // Scoped to side-charges (parentPaymentId set) so normal booking refunds skip
  // this write entirely. A refund of part of it leaves the charge standing.
  if (payment.parentPaymentId && completesFullRefund) {
    await transitionOverage(
      tx,
      { paymentId: payment.id, overageBehavior: "CHARGE_MEMBER" },
      "REVERSED",
      { reversedAt: new Date() },
      { fromIn: ["CHARGED"] },
    );
  }

  // -----------------------------------------------------------------------
  // Step 8: General audit row (only when we did NOT already write a
  // clawback row above for the same org — keeps the audit log focused).
  // For payments tagged with an `organizationId` we still want a
  // category: INVOICE row so the org-side audit feed shows the refund.
  // -----------------------------------------------------------------------
  if (payment.organizationId && !orgClawbackAudited) {
    await tx.orgAuditLog.create({
      data: {
        organizationId: payment.organizationId,
        actorOrgMembershipId: null,
        category: "INVOICE",
        action: AUDIT_ACTIONS.INVOICE.INVOICE_REFUNDED,
        description: `Refund of ${formatCurrencyAmount(input.amountPaise, "INR")} processed`,
        details: {
          paymentId: payment.id,
          refundId: input.refundId,
          amountPaise: input.amountPaise,
          reason: input.reason,
          initiatedByUserId: input.initiatedByUserId ?? null,
        } as Prisma.InputJsonValue,
      },
    });
  }

  // -----------------------------------------------------------------------
  // Step 9 (#771 P0-5): double-entry reversal (dual-write). A refund reverses
  // recognized revenue / payable / GST and returns the funding to its source.
  // Balanced by construction — PLATFORM_FEE absorbs the rounding plug.
  // Wrapped so a ledger imbalance can never block the refund during dual-write.
  // -----------------------------------------------------------------------
  try {
    const orgId = payment.organizationId ?? null;
    const credits: Posting[] = [];
    for (const { leg, reverse } of legAmounts) {
      if (reverse <= 0) continue;
      let kind: LedgerAccountKind | null = null;
      let organizationId: string | null = null;
      switch (leg.source) {
        case "CARD":
          // A refund staff made by bank transfer left our own account, not the gateway's balance.
          kind = isBankRefund(refundRow?.refundId)
            ? "CASH"
            : gatewayCashAccount().kind;
          break;
        case "WALLET":
          kind = "WALLET";
          // Same attribution as the wallet balance/audit row and the TOPUP
          // posting (wallet.ts): the wallet's OWNER org, falling back from
          // the payment tag. Keying off payment.organizationId alone posted
          // org-wallet-funded B2C refunds to a null-org WALLET account —
          // guaranteed WALLET_BALANCE_DRIFT at reconcile.
          organizationId = orgId ?? walletOwnerOrgId;
          break;
        case "INVOICE_ACCRUAL":
        case "OVERAGE_INVOICE_ACCRUAL":
          // The clawed-back shares return to the platform that absorbed them.
          kind = forgivenInvoice ? "PLATFORM_FEE" : "ORG_RECEIVABLE";
          organizationId = forgivenInvoice ? null : orgId;
          break;
        case "REFERRAL_CREDIT":
          kind = "PLATFORM_PROMO";
          break;
        case "LICENSE":
          break;
      }
      if (kind) {
        credits.push({
          account: { kind, organizationId },
          direction: "CREDIT",
          amountPaise: reverse,
        });
      }
    }
    // A funded booking's DISCOUNT goes back with its funding, so the plug
    // below returns the platform fee instead of crediting the discount to it.
    // Goodwill undoes no sale, so it returns no discount.
    if (credits.length > 0 && basis.discountBackPaise > 0 && !isGoodwill) {
      credits.push({
        account: { kind: "DISCOUNT" },
        direction: "CREDIT",
        amountPaise: basis.discountBackPaise,
      });
    }
    // #1003 — a LICENSE-funded booking has exactly one leg and it is worth
    // zero (the contract absorbs the cost, so no money moves per booking), yet
    // `Payment.amountPaise` is the full price. So `legAmounts` comes back empty,
    // `fundingTotal` is 0, and this whole block used to be skipped — while
    // Steps 6 and 7 above had already reversed the expert's and the org's
    // share. The booking journal DID post for these: with no funding debit it
    // debits DISCOUNT for the gross and credits the payables and GST
    // (earnings-service.ts). Leaving the reversal unposted stranded those
    // credits forever as EARNINGS_LEDGER_DRIFT the reconciler cannot repair.
    //
    // Crediting DISCOUNT by the same proportional gross makes this the exact
    // inverse of that journal: the existing plug then debits the payables, the
    // GST and the platform fee, and the transaction balances by construction.
    if (
      credits.length === 0 &&
      (payment.earnings.length > 0 || payment.organizationEarnings.length > 0)
    ) {
      const discountBack =
        proportion(payment.originalAmountPaise) +
        proportion(payment.taxAmountPaise ?? 0);
      if (discountBack > 0) {
        credits.push({
          account: { kind: "DISCOUNT" },
          direction: "CREDIT",
          amountPaise: discountBack,
        });
      }
    }

    // Goodwill that covered money owed is no longer the platform's own cost.
    const coveredCost = await goodwillCostPaise(
      tx,
      payment,
      onShares.coveredPaise,
    );
    if (coveredCost > 0) {
      credits.push({
        account: { kind: "PLATFORM_GOODWILL" },
        direction: "CREDIT",
        amountPaise: coveredCost,
      });
    }
    const fundingTotal = credits.reduce((s, c) => s + c.amountPaise, 0);
    if (fundingTotal > 0) {
      // APPLIED total (Step 6); `platformPlug` lands any un-clawed remainder on
      // PLATFORM_FEE rather than debiting a payable for paise never taken back.
      const consRev = payment.earnings.reduce(
        (s, e) => s + (appliedByEarning.get(e.id) ?? 0),
        0,
      );
      // APPLIED (Step 7's `appliedByOrgEarning`), for the same reason as consRev.
      const orgRev = payment.organizationEarnings.reduce(
        (s, o) => s + (appliedByOrgEarning.get(o.id) ?? 0),
        0,
      );
      // Default a missing taxAmountPaise to 0. A `null`/`undefined` here would
      // make gstRev NaN → the platform plug NaN → the posting silently lose a leg
      // and (now that the ledger blocks) roll the whole refund back. taxAmountPaise
      // defaults to 0 in the schema, but legacy/imported rows may lack it.
      // Past the s.34(2) cutoff the GST stays with the government and the platform bears it.
      const isPastCutoff = () =>
        linkedOrgInvoice?.issuedAt
          ? isPastGstCreditNoteCutoff(linkedOrgInvoice.issuedAt, cascadeNow)
          : isPastConsumerGstCutoff(tx, payment, cascadeNow);
      const gstStays =
        forgivenInvoice || (taxPaise > 0 && (await isPastCutoff()));
      const gstRev = gstStays ? 0 : gstShare;
      // A member overage side-payment refund reverses the accounts its capture credited.
      const overageCapture = payment.parentPaymentId
        ? await overageCaptureCredits(tx, payment.id)
        : [];
      // #776 — PLATFORM_FEE is the residual: on a full refund it equals the
      // booking's fee exactly; on a partial refund it absorbs the ≤3-paise
      // floor remainder of the other shares (the platform absorbs rounding).
      // Invariant-safe — EARNINGS_LEDGER_DRIFT reconciles BOOKING postings, not
      // REFUND ones — so this never drifts the audited fee. Keep as a single
      // plug: no separately-signed account is a correct home for the remainder.
      const platformPlug = fundingTotal - consRev - orgRev - gstRev;
      const debits: Posting[] = [];
      if (platformPlug > 0) {
        if (overageCapture.length > 0) {
          // GST kept past the cutoff is the platform's to bear.
          const absorbedGst = Math.min(platformPlug, gstShare - gstRev);
          debits.push(
            ...reverseOverageCapture(
              overageCapture,
              platformPlug - absorbedGst,
              completesFullRefund,
            ),
          );
          if (absorbedGst > 0) {
            debits.push({
              account: { kind: "PLATFORM_FEE" },
              direction: "DEBIT",
              amountPaise: absorbedGst,
            });
          }
        } else {
          // Funding returned exceeds the reversed shares → platform gives back
          // its fee portion, or bears goodwill as its own cost.
          debits.push({
            account: {
              kind: isGoodwill ? "PLATFORM_GOODWILL" : "PLATFORM_FEE",
            },
            direction: "DEBIT",
            amountPaise: platformPlug,
          });
        }
      }
      // #812 — debit each collaborator's own EXPERT_PAYABLE by its reversed
      // share, mirroring the per-collaborator credits the booking journal posts
      // (earnings-service.ts). The old code summed every share into consRev and
      // debited it all to the OWNER's account, which balanced the transaction but
      // left collaborators' payables un-reversed in the ledger — an invisible
      // per-account divergence on every multi-collaborator refund.
      for (const earning of payment.earnings) {
        // #Bugfix — debit what the CAS ACTUALLY applied, not the request;
        // anything else is unrepairable EARNINGS_LEDGER_DRIFT.
        const earningRev = appliedByEarning.get(earning.id) ?? 0;
        if (earningRev > 0) {
          debits.push({
            account: {
              kind: "EXPERT_PAYABLE",
              expertProfileId: earning.expertProfileId,
            },
            direction: "DEBIT",
            amountPaise: earningRev,
          });
        }
      }
      if (payment.organizationEarnings.length > 0) {
        for (const orgEarn of payment.organizationEarnings) {
          const orgDelta = appliedByOrgEarning.get(orgEarn.id) ?? 0;
          const hostOrgId = orgEarn.organizationId ?? orgId;
          if (orgDelta > 0 && hostOrgId) {
            debits.push({
              account: { kind: "ORG_PAYABLE", organizationId: hostOrgId },
              direction: "DEBIT",
              amountPaise: orgDelta,
            });
          }
        }
      } else if (orgRev > 0 && orgId) {
        debits.push({
          account: { kind: "ORG_PAYABLE", organizationId: orgId },
          direction: "DEBIT",
          amountPaise: orgRev,
        });
      }
      if (gstRev > 0) {
        debits.push({
          account: { kind: "GST_PAYABLE" },
          direction: "DEBIT",
          amountPaise: gstRev,
        });
      }
      if (platformPlug < 0) {
        // Reversed shares exceed the funding returned (rounding /
        // referral-credit-funded portion). #778 §C residual policy: PLATFORM_FEE
        // absorbs the shortfall so the reversal is ALWAYS balanced. The prior
        // `platformPlug >= 0` guard silently dropped the posting on this path,
        // diverging earnings from the ledger irreparably (reconcile flagged
        // EARNINGS_LEDGER_DRIFT it could not repair).
        credits.push({
          account: { kind: "PLATFORM_FEE" },
          direction: "CREDIT",
          amountPaise: -platformPlug,
        });
      }
      const debitTotal = debits.reduce((s, d) => s + d.amountPaise, 0);
      const creditTotal = credits.reduce((s, c) => s + c.amountPaise, 0);
      if (debits.length > 0) {
        if (debitTotal !== creditTotal) {
          // Unreachable given the plug — a mismatch is a real logic bug. Surface
          // it (caught + logged below; reconcile flags it) instead of letting a
          // fall-through silently skip the reversal.
          throw new Error(
            `refund reversal unbalanced: Dr ${debitTotal} Cr ${creditTotal}`,
          );
        }
        await postLedgerTxn(tx, {
          idempotencyKey: `refund:${input.refundId}`,
          kind: "REFUND",
          paymentId: payment.id,
          postings: [...debits, ...credits],
        });
      }
    }
  } catch (err) {
    // #812 — the refund cascade runs inside the caller's tx, so a ledger
    // imbalance must roll the whole cascade back rather than half-applying the
    // earnings/leg reversals with no balanced journal. Record the drift on its
    // own connection (survives rollback), then RE-THROW. Callers (the cron / the
    // gateway webhook) retry the refund, so the customer refund is not lost — it
    // is re-driven atomically.
    console.error(
      `[ledger] refund reversal posting FAILED for payment ${payment.id} — rolling back the cascade: ${err instanceof Error ? err.message : String(err)}`,
    );
    reportSentryError(err, {
      subsystem: "payments",
      contexts: {
        refund: { paymentId: payment.id, refundId: input.refundId },
      },
    });
    // #1582 B-P1-02 — deliberately NOT `db: tx`: the rethrow below rolls the
    // tx back, so a tx-client row would vanish; the global insert queues
    // behind the rollback (PG_POOL_MAX=1) and lands once it releases.
    void recordSystemErrorSafe({
      organizationId: payment.organizationId ?? null,
      category: "LEDGER",
      summary: `Refund reversal ledger posting failed for payment ${payment.id}`,
      err,
      context: { paymentId: payment.id, refundId: input.refundId },
    });
    throw err;
  }

  if (payment.appointment?.mentorship?.status === "CANCELLED") {
    await stampTranchesOnCancel(tx, {
      paymentId: payment.id,
      now: new Date(),
    });
  }
  if (payment.appointment?.trial?.status === "CANCELLED") {
    await stampTrialEarningsOnCancel(tx, {
      paymentId: payment.id,
      now: new Date(),
    });
  }

  return {
    legsReversed,
    expertEarningsReversed,
    organizationEarningsReversed,
    clawbackInitiated,
  };
}

// ============================================================================
// Credit-note minting (#776 / #778 §D) — shared by the cascade + webhook
// ============================================================================

export type OrgCreditNoteMintResult = {
  creditNoteId: string | null;
  /** The note's total; absent when there is no note. */
  totalPaise?: number;
  /** The GST inside that total, and the GST it could not reverse. */
  taxPaise?: number;
  unreversedTaxPaise?: number;
  /** #1582 C-P0-01 — set when the cumulative cap refused a further note. */
  outcome?: "FULLY_CREDITED";
};

/** What credit notes may still reverse of a supply or an invoice: the gross, and the tax inside it. */
interface CreditRoom {
  grossPaise: number;
  taxPaise: number;
}

/**
 * A note's tax split as its invoice split it: CGST floored, SGST the odd paisa,
 * counted over every note on the invoice so no head is ever credited past the invoice's.
 */
async function creditNoteTaxHeads(
  tx: Tx,
  invoice: {
    id: string;
    igstPaise: number;
    cgstPaise: number;
    sgstPaise: number;
  },
  cnTax: number,
): Promise<{ cnIgst: number; cnCgst: number; cnSgst: number }> {
  if (invoice.igstPaise > 0) return { cnIgst: cnTax, cnCgst: 0, cnSgst: 0 };
  if (cnTax <= 0) return { cnIgst: 0, cnCgst: 0, cnSgst: 0 };
  const credited = await tx.creditNote.aggregate({
    where: { invoiceId: invoice.id },
    _sum: { cgstPaise: true, sgstPaise: true },
  });
  const cgstRoom = Math.max(
    0,
    invoice.cgstPaise - sumPaise(credited._sum.cgstPaise),
  );
  const sgstRoom = Math.max(
    0,
    invoice.sgstPaise - sumPaise(credited._sum.sgstPaise),
  );
  const cnCgst = Math.min(
    cgstRoom,
    Math.max(Math.floor(cnTax / 2), cnTax - sgstRoom),
  );
  return { cnIgst: 0, cnCgst, cnSgst: cnTax - cnCgst };
}

/** What is left of `billed` after the notes `where` selects. Aggregations bypass the money extension, hence `sumPaise`. */
async function roomAfterNotes(
  tx: Tx,
  billed: CreditRoom,
  where: Prisma.CreditNoteWhereInput,
): Promise<CreditRoom> {
  const notes = await tx.creditNote.aggregate({
    where,
    _sum: { totalPaise: true, subtotalPaise: true, unreversedTaxPaise: true },
  });
  const totalPaise = sumPaise(notes._sum.totalPaise);
  const unreversedTaxPaise = sumPaise(notes._sum.unreversedTaxPaise);
  const taxPaise =
    totalPaise - sumPaise(notes._sum.subtotalPaise) + unreversedTaxPaise;
  return {
    grossPaise: billed.grossPaise - totalPaise - unreversedTaxPaise,
    taxPaise: Math.max(0, billed.taxPaise - taxPaise),
  };
}

/** Locks the invoice and reads what its credit notes leave of it, mirroring the consumer minter's cap. */
async function invoiceCreditRoom(
  tx: Tx,
  invoice: { id: string; totalPaise: number; subtotalPaise: number },
): Promise<CreditRoom> {
  await tx.$executeRaw`SELECT id FROM "OrganizationInvoice" WHERE id = ${invoice.id} FOR UPDATE`;
  return roomAfterNotes(
    tx,
    {
      grossPaise: invoice.totalPaise,
      taxPaise: invoice.totalPaise - invoice.subtotalPaise,
    },
    { invoiceId: invoice.id },
  );
}

/** How much of an org invoice is still creditable once every note already issued against it is summed. */
export async function remainingOrgInvoiceCreditPaise(
  tx: Tx,
  invoice: { id: string; totalPaise: number; subtotalPaise: number },
): Promise<number> {
  return (await invoiceCreditRoom(tx, invoice)).grossPaise;
}

/**
 * What a note crediting one booking may reverse: what its own line leaves, at the
 * line's own tax, and never more than the invoice leaves. A line with no tax of
 * its own sits on an invoice of one rate, where the invoice's room is the answer.
 */
async function bookingCreditRoom(
  tx: Tx,
  invoice: { id: string; totalPaise: number; subtotalPaise: number },
  paymentId: string,
  /** The overage that is credited: its earlier notes count, also on a line of its own. */
  creditedOverageEventId?: string,
): Promise<CreditRoom> {
  const left = await invoiceCreditRoom(tx, invoice);
  const line = await tx.invoiceLineItem.findFirst({
    where: { invoiceId: invoice.id, paymentId },
    select: { quantity: true, unitPricePaise: true, taxPaise: true },
  });
  if (!line || line.taxPaise === null) return left;
  // A base billed on its own line of this invoice was credited there, not on the booking's.
  const ownLines = await tx.paymentLeg.findMany({
    where: {
      source: "INVOICE_ACCRUAL",
      sourceRef: { not: null },
      payment: {
        parentPaymentId: paymentId,
        billableToOrgInvoiceId: invoice.id,
      },
    },
    select: { sourceRef: true },
  });
  const billedApart = ownLines.flatMap((l) => l.sourceRef ?? []);
  // The part of one that was never held keeps the line of the charge it came from.
  const splitOff = await tx.overageEvent.findMany({
    where: {
      OR: billedApart.map((id) => ({
        batchKey: { startsWith: `${GIVEN_BACK_KEY_PREFIX}${id}:` },
      })),
    },
    select: { id: true },
  });
  const onOwnLine = [...billedApart, ...splitOff.map((e) => e.id)];
  const supply = await roomAfterNotes(
    tx,
    {
      grossPaise: line.quantity * line.unitPricePaise + line.taxPaise,
      taxPaise: line.taxPaise,
    },
    {
      invoiceId: invoice.id,
      OR: [
        { refund: { paymentId } },
        { dispute: { paymentId } },
        {
          // An organisation's extra charge under the booking has a line, and a room, of its own.
          overageEvent: {
            overageBehavior: "CHARGE_MEMBER",
            id: { notIn: onOwnLine },
            bookingUtilization: { paymentId },
          },
        },
        {
          // One on this payment's own line shares its room, whichever event names the note.
          overageEvent: {
            overageBehavior: "CHARGE_ORG",
            OR: [
              { paymentId },
              { paymentId: null, bookingUtilization: { paymentId } },
            ],
          },
        },
        ...(creditedOverageEventId
          ? [{ overageEventId: creditedOverageEventId }]
          : []),
      ],
    },
  );
  if (supply.grossPaise <= left.grossPaise) {
    return { ...supply, taxPaise: Math.min(supply.taxPaise, left.taxPaise) };
  }
  return {
    grossPaise: left.grossPaise,
    taxPaise: Math.min(
      prorate(left.grossPaise, supply.taxPaise, supply.grossPaise, "round"),
      left.taxPaise,
    ),
  };
}

/** Records the refused over-credit for ops; no money moved, so it is expected. */
async function reportOrgCreditNoteFullyCredited(
  tx: Tx,
  params: {
    organizationId: string;
    invoiceId: string;
    requestedPaise: number;
    refundId?: string;
    disputeId?: string;
  },
): Promise<void> {
  // #1582 B-P1-02 — through the tx (PG_POOL_MAX=1); this branch commits.
  await recordSystemEventSafe({
    db: tx,
    organizationId: params.organizationId,
    category: "BILLING",
    severity: "WARN",
    message: `CREDIT_NOTE_FULLY_CREDITED: invoice ${params.invoiceId} is credited in full; ${params.requestedPaise}p not reversed`,
    context: {
      invoiceId: params.invoiceId,
      requestedPaise: params.requestedPaise,
      refundId: params.refundId ?? null,
      disputeId: params.disputeId ?? null,
    },
  });
  reportSentryMessage("CREDIT_NOTE_FULLY_CREDITED", {
    subsystem: "payments",
    expected: true,
    level: "warning",
    extra: {
      invoiceId: params.invoiceId,
      requestedPaise: params.requestedPaise,
    },
  });
}

/**
 * Mint a GST credit note (CGST Sec 34 / Rule 53) for the invoiced portion of a
 * refund. Self-contained (loads its own data) and **idempotent on refundId**,
 * so it's safe to call from BOTH `applyRefundCascade` (app/cron-initiated) and
 * the gateway-refund webhook (which bypasses the cascade) — exactly once per
 * refund regardless of webhook redelivery or cron retry.
 *
 * Only the credit note is shared this way: it's a standalone artifact that
 * doesn't depend on funding-source reversal having happened. The double-entry
 * refund ledger posting and leg/wallet reversal are NOT shared here — those are
 * coupled to actual money movement the legacy webhook path doesn't perform, and
 * reproducing them there would risk WALLET_BALANCE_DRIFT (tracked separately).
 *
 * No-op (returns null) for non-invoiced payments. Must run inside a tx.
 */
export async function mintRefundCreditNote(
  tx: Tx,
  params: {
    paymentId: string;
    amountPaise: number;
    reason: string;
    // #738-B — exactly one trigger keys the note: a Refund (app/gateway
    // refund) or a Dispute (chargeback LOST). Both are @unique on
    // CreditNote, so each path is idempotent independently.
    refundId?: string;
    disputeId?: string;
    now?: Date;
    /** The GST in it, where a session's payers did not pay the price and its GST alike; else the line's own share. */
    taxPaise?: number;
  },
): Promise<OrgCreditNoteMintResult> {
  if (!params.refundId === !params.disputeId) {
    throw new Error(
      "mintRefundCreditNote: exactly one of refundId/disputeId must be set",
    );
  }
  const payment = await tx.payment.findUnique({
    where: { id: params.paymentId },
    select: {
      id: true,
      amountPaise: true,
      createdAt: true,
      organizationId: true,
      billableToOrgInvoiceId: true,
      legs: { select: { source: true, amountPaise: true } },
    },
  });
  if (
    !payment ||
    !payment.billableToOrgInvoiceId ||
    !payment.organizationId ||
    payment.amountPaise <= 0
  ) {
    return { creditNoteId: null };
  }

  // Idempotency: one credit note per trigger (refundId/disputeId @unique).
  // Probe first so a replay returns the existing note instead of throwing on
  // the constraint (and never burns a gapless sequence number).
  const existing = await tx.creditNote.findUnique({
    where: params.refundId
      ? { refundId: params.refundId }
      : { disputeId: params.disputeId! },
    select: { id: true },
  });
  if (existing) return { creditNoteId: existing.id };

  // Proportional reversal of the invoice-accrual legs (no remainder-absorb —
  // a credit note is a tax document; strict proportion is correct).
  const proportion = (original: number): number =>
    prorate(original, params.amountPaise, payment.amountPaise);
  const invoicedReverse = payment.legs
    .filter(
      (l) =>
        l.source === "INVOICE_ACCRUAL" ||
        l.source === "OVERAGE_INVOICE_ACCRUAL",
    )
    .reduce((s, l) => s + Math.max(proportion(l.amountPaise), 0), 0);
  if (invoicedReverse <= 0) return { creditNoteId: null };

  const invoice = await tx.organizationInvoice.findUnique({
    where: { id: payment.billableToOrgInvoiceId },
    select: {
      id: true,
      status: true,
      invoiceNumber: true,
      issuedAt: true,
      purchaseOrderId: true,
      subtotalPaise: true,
      totalPaise: true,
      igstPaise: true,
      cgstPaise: true,
      sgstPaise: true,
    },
  });
  const org = await tx.organization.findUnique({
    where: { id: payment.organizationId },
    select: { id: true, slug: true, invoiceNumberPrefix: true },
  });
  if (!invoice || !org) return { creditNoteId: null };

  // #776 / PR#785 review — only credit-note an invoice that was actually issued
  // to the buyer. `rollupOrgInvoiceAccruals({ issueImmediately:false })` stamps
  // Payment.billableToOrgInvoiceId on a DRAFT invoice; minting a CGST Sec 34 credit
  // note against an unissued document is a filing defect. DRAFT accruals are netted
  // down on the leg instead (see the INVOICE_ACCRUAL refund branch above).
  if (invoice.status === "DRAFT" || !invoice.issuedAt) {
    return { creditNoteId: null };
  }

  // Two partial refunds and a LOST dispute never reverse more than the booking was billed.
  const room = await bookingCreditRoom(tx, invoice, payment.id);
  if (room.grossPaise <= 0) {
    await reportOrgCreditNoteFullyCredited(tx, {
      organizationId: org.id,
      invoiceId: invoice.id,
      requestedPaise: invoicedReverse,
      refundId: params.refundId,
      disputeId: params.disputeId,
    });
    return { creditNoteId: null, outcome: "FULLY_CREDITED" };
  }
  const grossPaise = Math.min(invoicedReverse, room.grossPaise);
  const taxPaise =
    params.taxPaise === undefined
      ? prorate(grossPaise, room.taxPaise, room.grossPaise, "round")
      : Math.min(params.taxPaise, grossPaise, room.taxPaise);
  const cnSubtotal = grossPaise - taxPaise;
  const commercial = isPastGstCreditNoteCutoff(invoice.issuedAt, params.now);
  const cnTax = commercial ? 0 : taxPaise;
  const cnTotal = cnSubtotal + cnTax;
  const unreversedTaxPaise = taxPaise - cnTax;
  const { cnIgst, cnCgst, cnSgst } = await creditNoteTaxHeads(
    tx,
    invoice,
    cnTax,
  );

  const { creditNoteNumber, fiscalYear } = await generateOrgCreditNoteNumber(
    tx,
    org,
    params.now ?? new Date(),
    invoice,
  );

  const cn = await tx.creditNote.create({
    data: {
      creditNoteNumber,
      fiscalYear,
      organizationId: org.id,
      invoiceId: invoice.id,
      refundId: params.refundId,
      reason: commercial
        ? `${COMMERCIAL_CREDIT_NOTE_REASON_PREFIX}${params.reason}`
        : params.reason,
      isCommercial: commercial,
      subtotalPaise: cnSubtotal,
      igstPaise: cnIgst,
      cgstPaise: cnCgst,
      sgstPaise: cnSgst,
      totalPaise: cnTotal,
      unreversedTaxPaise,
      status: "ISSUED",
      issuedAt: new Date(),
      // #738-B — chargeback-minted notes link the dispute for the audit trail.
      disputeId: params.disputeId ?? null,
    },
    select: { id: true },
  });
  // Retain the order until gateway inspection; its capture webhook may be missing.
  await restorePurchaseOrderForCredit(tx, {
    invoice,
    freedPaise: cnTotal + unreversedTaxPaise,
  });
  return { creditNoteId: cn.id, totalPaise: cnTotal };
}

/**
 * A refund of a booking credits its part of every unpaid overage base an issued invoice bills on its own line, one
 * note per refund, and lowers the accrual by exactly what the note credits. A draft's line is lowered instead.
 */
async function creditBilledBases(
  tx: Tx,
  paymentId: string,
  organizationId: string,
  share: BookingRefundShare,
): Promise<void> {
  for (const base of await billedBasesOf(tx, paymentId)) {
    const returnedPaise = Math.min(
      refundedPartPaise(base.paise, share),
      base.returnablePaise,
    );
    if (returnedPaise <= 0) continue;
    const { totalPaise: creditedPaise = 0 } = await mintInvoiceRefundCreditNote(
      tx,
      {
        invoiceId: base.invoiceId,
        overageEventId: base.overageEventId,
        overageRefundId: share.refundId,
        supplyPaymentId: base.supplyPaymentId,
        untaxedPaise: returnedPaise,
        reason: "Session past the limit, refunded with its booking",
      },
    );
    if (creditedPaise > 0) {
      await lowerCreditedBase(tx, base, organizationId, creditedPaise);
    }
  }
}

/**
 * A refund of a booking returns its part of every extra charge the organisation pays on a line of its own: a note
 * with its GST where an issued invoice bills it, one per refund, else a smaller accrual for the next invoice.
 * Answers the charges with nothing left. What no note could take off, or has no refund to name, is named for a person.
 */
async function returnOrgCharges(
  tx: Tx,
  paymentId: string,
  share: Omit<BookingRefundShare, "refundId"> & { refundId: string | null },
): Promise<Set<string>> {
  const returned = new Set<string>();
  const stillBilled: Parameters<typeof warnChargesStillBilled>[2] = [];
  for (const charge of await orgChargesOf(tx, paymentId)) {
    const returnedPaise =
      share.afterPaise < share.beforePaise
        ? refundedPartPaise(charge.leftPaise, share)
        : 0;
    if (returnedPaise <= 0) continue;
    const invoiceId = charge.issuedInvoiceId;
    let offPaise = 0;
    let covered = false;
    if (invoiceId === null || share.refundId !== null) {
      ({ offPaise, covered } = await takeOffOrgCharge(
        tx,
        charge,
        returnedPaise,
        {
          overageRefundId: share.refundId ?? undefined,
          reason: "Session past the limit, refunded with its booking",
        },
      ));
    }
    if (invoiceId !== null && !covered && offPaise < returnedPaise) {
      stillBilled.push({
        paymentId: charge.paymentId,
        invoiceId,
        paise: returnedPaise - offPaise,
      });
    }
    if (covered || offPaise === charge.leftPaise) {
      returned.add(charge.overageEventId);
    }
  }
  await warnChargesStillBilled(tx, paymentId, stillBilled);
  return returned;
}

/**
 * Takes a part of the organisation's extra charge off what it owes: a note with its GST where an issued invoice bills
 * it, else a smaller accrual or money back on its wallet. `covered` says the invoice had nothing left to credit.
 */
export async function takeOffOrgCharge(
  tx: Tx,
  charge: OrgCharge,
  paise: number,
  note: { overageRefundId?: string; reason: string },
): Promise<{ offPaise: number; covered: boolean }> {
  if (!charge.issuedInvoiceId) {
    await lowerOrgCharge(tx, charge, paise);
    return { offPaise: paise, covered: false };
  }
  const minted = await mintInvoiceRefundCreditNote(tx, {
    invoiceId: charge.issuedInvoiceId,
    overageEventId: charge.overageEventId,
    supplyPaymentId: charge.paymentId,
    amountPaise: paise,
    ...note,
  });
  const { totalPaise = 0, taxPaise = 0, unreversedTaxPaise = 0 } = minted;
  // The GST a commercial note leaves unreversed was returned too, so a later refund does not ask for it again.
  const offPaise = totalPaise + unreversedTaxPaise;
  if (offPaise > 0) {
    await lowerOrgCharge(tx, charge, offPaise, {
      credited: { totalPaise, taxPaise },
    });
  }
  return { offPaise, covered: minted.outcome === "FULLY_CREDITED" };
}

/**
 * Goodwill that turned out to cover money owed returns its part of the organisation's extra charges too. The note
 * names a goodwill refund with no note yet.
 */
export async function returnCoveredOrgCharges(
  tx: Tx,
  paymentId: string,
  { beforePaise, coveredPaise }: { beforePaise: number; coveredPaise: number },
): Promise<void> {
  const goodwill = await tx.refund.findFirst({
    where: { paymentId, purpose: "GOODWILL", overageCreditNotes: { none: {} } },
    orderBy: { createdAt: "asc" },
    select: { id: true },
  });
  const returned = await returnOrgCharges(tx, paymentId, {
    refundId: goodwill?.id ?? null,
    beforePaise,
    afterPaise: beforePaise - coveredPaise,
  });
  await transitionOverage(
    tx,
    { id: { in: [...returned] } },
    "REVERSED",
    { reversedAt: new Date() },
    { fromIn: ["PENDING", "ACCRUED", "CHARGED"] },
  );
}

/**
 * #776 / PR#785 review — mint a GST credit note (CGST Sec 34) for a refunded
 * ORG INVOICE payment (the org paid an OrganizationInvoice via the gateway and
 * that payment was refunded). The booking-centric `mintRefundCreditNote` keys off
 * a Payment's invoice-accrual legs and doesn't cover this path. Idempotent on
 * its one trigger (each unique on CreditNote); only issues against an
 * ISSUED/PAID invoice — never a DRAFT. Must run inside a tx.
 */
export async function mintInvoiceRefundCreditNote(
  tx: Tx,
  params: {
    invoiceId: string;
    reason: string;
  } & (
    | {
        gatewayRefundId: string;
        amountPaise: number;
        untaxedPaise?: never;
        overageEventId?: never;
        overageRefundId?: never;
        voidedInvoiceId?: never;
      }
    | {
        overageEventId: string;
        /** The booking whose base is credited; the note is capped at that line. */
        supplyPaymentId: string;
        /** The part of the base to credit. Its tax is not on its line, so the note reverses none. */
        untaxedPaise: number;
        amountPaise?: never;
        /** The booking refund that returned it; absent when the member paid it. */
        overageRefundId?: string;
        gatewayRefundId?: never;
        voidedInvoiceId?: never;
      }
    | {
        overageEventId: string;
        /** The organisation's extra charge on a line of its own; the note is capped at that line. */
        supplyPaymentId: string;
        /** The part of the charge to credit, with its GST. */
        amountPaise: number;
        untaxedPaise?: never;
        /** The booking refund that returned it; absent when its sessions left the plan. */
        overageRefundId?: string;
        gatewayRefundId?: never;
        voidedInvoiceId?: never;
      }
    | {
        voidedInvoiceId: string;
        amountPaise: number;
        untaxedPaise?: never;
        gatewayRefundId?: never;
        overageEventId?: never;
        overageRefundId?: never;
      }
  ),
): Promise<OrgCreditNoteMintResult> {
  // Idempotent on whichever trigger raised it (each is unique).
  const known = {
    id: true,
    totalPaise: true,
    subtotalPaise: true,
    unreversedTaxPaise: true,
  } as const;
  const existing = params.overageEventId
    ? await tx.creditNote.findFirst({
        where: {
          overageEventId: params.overageEventId,
          overageRefundId: params.overageRefundId ?? null,
        },
        select: known,
      })
    : await tx.creditNote.findUnique({
        where: params.voidedInvoiceId
          ? { voidedInvoiceId: params.voidedInvoiceId }
          : { gatewayRefundId: params.gatewayRefundId },
        select: known,
      });
  if (existing) {
    const { id, totalPaise, subtotalPaise, unreversedTaxPaise } = existing;
    return {
      creditNoteId: id,
      totalPaise,
      taxPaise: totalPaise - subtotalPaise,
      unreversedTaxPaise,
    };
  }

  const invoice = await tx.organizationInvoice.findUnique({
    where: { id: params.invoiceId },
    select: {
      id: true,
      organizationId: true,
      status: true,
      invoiceNumber: true,
      issuedAt: true,
      billingCycleStart: true,
      purchaseOrderId: true,
      subtotalPaise: true,
      totalPaise: true,
      igstPaise: true,
      cgstPaise: true,
      sgstPaise: true,
    },
  });
  if (
    !invoice ||
    invoice.totalPaise <= 0 ||
    invoice.status === "DRAFT" ||
    !invoice.issuedAt
  ) {
    return { creditNoteId: null };
  }

  const org = await tx.organization.findUnique({
    where: { id: invoice.organizationId },
    select: { id: true, slug: true, invoiceNumberPrefix: true },
  });
  if (!org) return { creditNoteId: null };

  // A whole-invoice note takes every supply in proportion, so it carries the tax still unreversed.
  const room =
    params.overageEventId === undefined
      ? await invoiceCreditRoom(tx, invoice)
      : await bookingCreditRoom(
          tx,
          invoice,
          params.supplyPaymentId,
          params.overageEventId,
        );
  if (room.grossPaise <= 0) {
    await reportOrgCreditNoteFullyCredited(tx, {
      organizationId: org.id,
      invoiceId: invoice.id,
      requestedPaise:
        params.untaxedPaise === undefined
          ? params.amountPaise
          : params.untaxedPaise,
      refundId:
        params.gatewayRefundId ??
        params.overageEventId ??
        params.voidedInvoiceId,
    });
    return { creditNoteId: null, outcome: "FULLY_CREDITED" };
  }

  let cnSubtotal: number;
  let taxPaise = 0;
  // A cycle invoice's earliest supply is its cycle start, so the cutoff runs from there.
  const pastCutoff = isPastGstCreditNoteCutoff(
    invoice.billingCycleStart ?? invoice.issuedAt,
  );
  if (params.untaxedPaise === undefined) {
    const grossPaise = Math.min(params.amountPaise, room.grossPaise);
    taxPaise = prorate(grossPaise, room.taxPaise, room.grossPaise, "round");
    cnSubtotal = grossPaise - taxPaise;
  } else {
    cnSubtotal = Math.min(params.untaxedPaise, room.grossPaise - room.taxPaise);
  }
  if (cnSubtotal + taxPaise <= 0) return { creditNoteId: null };
  const commercial = pastCutoff || params.untaxedPaise !== undefined;
  const cnTax = commercial ? 0 : taxPaise;
  const cnTotal = cnSubtotal + cnTax;
  const unreversedTaxPaise = taxPaise - cnTax;
  const { cnIgst, cnCgst, cnSgst } = await creditNoteTaxHeads(
    tx,
    invoice,
    cnTax,
  );

  const { creditNoteNumber, fiscalYear } = await generateOrgCreditNoteNumber(
    tx,
    org,
    new Date(),
    invoice,
  );

  const cn = await tx.creditNote.create({
    data: {
      creditNoteNumber,
      fiscalYear,
      organizationId: org.id,
      invoiceId: invoice.id,
      gatewayRefundId: params.gatewayRefundId ?? null,
      overageEventId: params.overageEventId ?? null,
      overageRefundId: params.overageRefundId ?? null,
      voidedInvoiceId: params.voidedInvoiceId ?? null,
      reason: pastCutoff
        ? `${COMMERCIAL_CREDIT_NOTE_REASON_PREFIX}${params.reason}`
        : params.reason,
      isCommercial: commercial,
      subtotalPaise: cnSubtotal,
      igstPaise: cnIgst,
      cgstPaise: cnCgst,
      sgstPaise: cnSgst,
      totalPaise: cnTotal,
      unreversedTaxPaise,
      status: "ISSUED",
      issuedAt: new Date(),
    },
    select: { id: true },
  });
  await restorePurchaseOrderForCredit(tx, {
    invoice,
    freedPaise: cnTotal + unreversedTaxPaise,
  });
  return {
    creditNoteId: cn.id,
    totalPaise: cnTotal,
    taxPaise: cnTax,
    unreversedTaxPaise,
  };
}
