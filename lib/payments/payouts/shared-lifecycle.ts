/**
 * Shared payout lifecycle primitives across the individual expert rail
 * (`payout-service.ts`) and the organization rail (`org-payout-service.ts`).
 */

import type { Prisma } from "@prisma/client";
import { computeMsmePaymentDeadline } from "@/lib/compliance/msme";
import { computeTdsForPayout } from "@/lib/compliance/tds";
import type { Posting } from "@/lib/payments/ledger/post";
import { SETTLEMENT_CURRENCY } from "@/lib/payments/settlement-currency";
import type { Tx } from "@/lib/prisma";
import {
  getFYDateRange,
  getIndianFinancialYear,
  getIndianFYQuarter,
} from "@/lib/payments/tax/tds-service";
import { MONEY_OWED_PAYMENT } from "@/scripts/earnings/release-earnings";
import { BEFORE_GO_LIVE_CODE } from "@/lib/dashboard/payout-failure-words";
import { PAYOUT_CONSTANTS } from "./constants";
import type { PayoutLookup } from "./payout-gateway-lookup";
import type { GatewayFailure } from "./payout-failure-class";
import { isDefinitiveGatewayRejection } from "./razorpay-payouts";

/** Claim gate, both payout rails: an active dispute on an earning's payment blocks the payout. */
export const DISPUTE_GATED_PAYMENT_WHERE = MONEY_OWED_PAYMENT.activeDispute;

/** Claim gate, both payout rails: a refund in flight or still owed on an earning's payment blocks the payout. */
export const REFUND_GATED_PAYMENT_WHERE = {
  OR: [MONEY_OWED_PAYMENT.refundInFlight, MONEY_OWED_PAYMENT.refundOwed],
} satisfies Prisma.PaymentWhereInput;

/** Claim gate, both payout rails: a member overage still unpaid on an earning's parent payment blocks the payout. */
export const MEMBER_OVERAGE_GATED_PAYMENT_WHERE =
  MONEY_OWED_PAYMENT.memberOverageUnpaid;

/** A no-op write on the FAILED member overages behind a payout's earnings, the only ones a READ COMMITTED retry
 *  can make owed, in its send's transaction: such a retry aborts it for a fresh read or waits for its commit. */
export async function lockMemberOveragesForSend(
  db: { overageEvent: Pick<Tx["overageEvent"], "updateMany"> },
  earningsPayment: Prisma.PaymentWhereInput,
): Promise<void> {
  await db.overageEvent.updateMany({
    where: {
      overageBehavior: "CHARGE_MEMBER",
      chargeStatus: "FAILED",
      payment: { parentPayment: earningsPayment },
    },
    data: { basePaise: { increment: 0 } },
  });
}

export type PayableLedgerAccount =
  | { kind: "EXPERT_PAYABLE"; expertProfileId: string }
  | { kind: "ORG_PAYABLE"; organizationId: string };

/**
 * Builds the balanced journal postings for a payout completion (`COMPLETED`):
 *   DEBIT  <EXPERT_PAYABLE | ORG_PAYABLE> = grossPayablePaise
 *   CREDIT CASH (when netCashPaise > 0)       = netCashPaise
 *   CREDIT TDS_PAYABLE = tdsPaise, or DEBIT it when tdsPaise < 0 (excess TDS credited back)
 */
export function buildPayoutCompletionPostings(params: {
  payableAccount: PayableLedgerAccount;
  grossPayablePaise: number;
  netCashPaise: number;
  tdsPaise: number;
}): Posting[] {
  return payoutPostings(params, "DEBIT");
}

/**
 * Builds the symmetric reversal postings when a previously `COMPLETED` payout
 * reverses (`payout.reversed` after completion): every completion posting with
 * its direction flipped.
 */
export function buildPayoutReversalPostings(params: {
  payableAccount: PayableLedgerAccount;
  grossPayablePaise: number;
  netCashPaise: number;
  tdsPaise: number;
}): Posting[] {
  return payoutPostings(params, "CREDIT");
}

function payoutPostings(
  params: {
    payableAccount: PayableLedgerAccount;
    grossPayablePaise: number;
    netCashPaise: number;
    tdsPaise: number;
  },
  payableDirection: "DEBIT" | "CREDIT",
): Posting[] {
  const opposite = payableDirection === "DEBIT" ? "CREDIT" : "DEBIT";
  const payable: Posting = {
    account: params.payableAccount,
    direction: payableDirection,
    amountPaise: params.grossPayablePaise,
  };
  const cash: Posting[] =
    params.netCashPaise > 0
      ? [
          {
            account: { kind: "CASH" },
            direction: opposite,
            amountPaise: params.netCashPaise,
          },
        ]
      : [];
  // Completions list the payable first and reversals list cash first.
  const postings: Posting[] =
    payableDirection === "DEBIT" ? [payable, ...cash] : [...cash, payable];
  if (params.tdsPaise !== 0) {
    postings.push({
      account: { kind: "TDS_PAYABLE" },
      direction: params.tdsPaise > 0 ? opposite : payableDirection,
      amountPaise: Math.abs(params.tdsPaise),
    });
  }
  return postings;
}

export interface CompletionTdsWindow {
  completedAt: Date;
  financialYear: string;
  quarter: number;
  start: Date;
  end: Date;
}

/**
 * The Indian financial year and quarter a payout's TDS record files under: the
 * payout's deduction date (`tdsDeductedAt`, its first submission), or the
 * completion instant for a payout that carries no stamp.
 */
export function resolveCompletionTdsWindow(
  completedAt: Date = new Date(),
): CompletionTdsWindow {
  const financialYear = getIndianFinancialYear(completedAt);
  const quarter = getIndianFYQuarter(completedAt);
  const { start, end } = getFYDateRange(financialYear);
  return { completedAt, financialYear, quarter, start, end };
}

/**
 * Converts a decimal TDS rate fraction (e.g. `0.001` for 0.1%, `0.10` for 10%)
 * into integer basis points (`10` bps = 0.1%, `1000` bps = 10%).
 */
export function tdsRateToBps(tdsRate: number): number {
  return Math.round(tdsRate * 10_000);
}

/**
 * Computes statutory Section 194-O TDS for an Indian-resident payee from whether
 * a PAN is on file (plaintext PAN decryption is deferred to Form 26Q filing).
 */
export function computeResidentPayoutTds(
  grossAmountPaise: number,
  panOnFile: boolean,
  resolvedRate?: Parameters<typeof computeTdsForPayout>[0]["resolvedRate"],
) {
  return computeTdsForPayout({
    grossAmountPaise,
    expert: { panOnFile },
    resolvedRate,
  });
}

/** An organisation payout's platform co-approval by its creator or by the organisation's own approver. */
export class PayoutMakerCheckerError extends Error {
  readonly httpStatus = 403;
  readonly code = "PAYOUT_MAKER_CHECKER_VIOLATION";
  constructor(message: string) {
    super(message);
    this.name = "PayoutMakerCheckerError";
  }
}

/**
 * Computes the MSMED Act Section 15 payment deadline for an expert or
 * organization payout.
 */
export function resolvePayoutMsmeDeadline(
  msmeStatus:
    | Parameters<typeof computeMsmePaymentDeadline>[0]["counterpartyMsmeStatus"]
    | null
    | undefined,
  writtenAgreement: boolean | null | undefined,
  invoiceDate: Date = new Date(),
): Date | null {
  return computeMsmePaymentDeadline({
    invoiceDate,
    counterpartyMsmeStatus: msmeStatus ?? "NONE",
    writtenAgreement: writtenAgreement ?? false,
  });
}

export type GatewaySubmissionFailureClass =
  "PERMANENT_4XX" | "TRANSIENT_OR_UNKNOWN";

/**
 * Classifies a gateway payout submission error as a definitive 4xx rejection
 * (`PERMANENT_4XX`, safe to transition to `FAILED` and release earnings) vs.
 * an ambiguous/transient failure (`TRANSIENT_OR_UNKNOWN`, keep `PROCESSING`
 * for reconciliation or retry with the same idempotency key).
 */
export function classifyGatewaySubmissionError(
  err: unknown,
): GatewaySubmissionFailureClass {
  return isDefinitiveGatewayRejection(err)
    ? "PERMANENT_4XX"
    : "TRANSIENT_OR_UNKNOWN";
}

/**
 * The payouts whose TDS falls in a period, on either rail: by the deduction
 * date, or by the completion instant for a payout that carries none.
 */
export function payoutsDeductedWithin(start: Date, end: Date) {
  return {
    OR: [
      { tdsDeductedAt: { gte: start, lt: end } },
      { tdsDeductedAt: null, processedAt: { gte: start, lt: end } },
    ],
  };
}

/** What one status read of a payout id proves, on either rail; `gatewayStatus` is the gateway's own word. */
export type PayoutStatusRead =
  | { kind: "COMPLETED"; gatewayStatus: string; utr?: string }
  | { kind: "IN_FLIGHT"; gatewayStatus: string }
  /** The gateway's own terminal refusal of this payout id: `failed` or `rejected`. */
  | {
      kind: "FAILED";
      gatewayStatus: string;
      gatewayReason?: string;
      gatewayFailure: GatewayFailure;
    }
  | { kind: "CANCELLED"; gatewayStatus: string }
  | {
      kind: "REVERSED";
      gatewayStatus: string;
      gatewayReason?: string;
      gatewayFailure: GatewayFailure;
    }
  /** Proves nothing about the money: the payout stays where it is. */
  | {
      kind: "HOLD";
      why:
        | "UNKNOWN_ID"
        | "READ_ERROR"
        | "UNKNOWN_STATUS"
        | "OTHER_DEBIT_ACCOUNT"
        | "NOT_INR";
      detail: string;
    };

/**
 * Classifies the gateway's answer to a status read. Only a terminal state the
 * gateway reports for that payout id moves a payout; an unknown id, a failed
 * read, a status this code does not know and a payout not in INR all hold it.
 */
export function classifyPayoutStatusRead(read: PayoutLookup): PayoutStatusRead {
  if (read.kind === "unknown_id") {
    return { kind: "HOLD", why: "UNKNOWN_ID", detail: read.detail };
  }
  if (read.kind === "gateway_error") {
    return { kind: "HOLD", why: "READ_ERROR", detail: read.detail };
  }
  if (read.kind === "other_debit_account") {
    return { kind: "HOLD", why: "OTHER_DEBIT_ACCOUNT", detail: read.detail };
  }
  if ((read.currency ?? SETTLEMENT_CURRENCY) !== SETTLEMENT_CURRENCY) {
    return {
      kind: "HOLD",
      why: "NOT_INR",
      detail: `RazorpayX reports the payout in ${read.currency || "a blank currency"}, not INR`,
    };
  }
  const gatewayStatus = read.status.toLowerCase();
  const gatewayReason = read.failureMessage || read.failureReason || undefined;
  const gatewayFailure: GatewayFailure = {
    code: read.failureCode ?? null,
    source: read.failureSource ?? null,
    gatewayStatus,
  };
  switch (gatewayStatus) {
    case "processed":
      return { kind: "COMPLETED", gatewayStatus, utr: read.utr };
    case "queued":
    case "pending":
    case "scheduled":
    case "processing":
      return { kind: "IN_FLIGHT", gatewayStatus };
    case "failed":
    case "rejected":
      return { kind: "FAILED", gatewayStatus, gatewayReason, gatewayFailure };
    case "cancelled":
      return { kind: "CANCELLED", gatewayStatus };
    case "reversed":
      return { kind: "REVERSED", gatewayStatus, gatewayReason, gatewayFailure };
    default:
      return { kind: "HOLD", why: "UNKNOWN_STATUS", detail: read.status };
  }
}

/**
 * The status the expert rail's webhook engine is handed for each read. A
 * reversal read on a payout not yet completed fails it; a completed payout's
 * reversal goes through `markExpertPayoutReversed`.
 */
export const EXPERT_STATUS_FOR_READ = {
  COMPLETED: "COMPLETED",
  IN_FLIGHT: "PROCESSING",
  FAILED: "FAILED",
  REVERSED: "FAILED",
  CANCELLED: "CANCELLED",
} as const satisfies Record<
  Exclude<PayoutStatusRead["kind"], "HOLD">,
  "PROCESSING" | "COMPLETED" | "FAILED" | "CANCELLED"
>;

/** What a rail found when it read the account a payout would be sent to. */
export type PayoutDestinationCheck =
  | { kind: "ok" }
  /** Missing, unverified or frozen: the payout cannot go there. */
  | { kind: "refused"; reason: string }
  /** Written since the first submission: the body a retry would send may differ from the one staged. */
  | { kind: "changed"; reason: string };

/** The stored reason of a payout holding practice money; the pages read its first word. */
const BEFORE_GO_LIVE_REASON = `${BEFORE_GO_LIVE_CODE}: an earning's payment is from before the go-live moment`;

/** The facts a send is decided on, read by the rail inside the transaction that records the attempt. */
export interface PayoutSendChecks {
  livePayoutsEnabled: boolean;
  platformHeld: () => Promise<boolean>;
  destination: () => Promise<PayoutDestinationCheck>;
  /** An earning's payment is from before the go-live moment (`lib/payments/go-live.ts`). */
  practiceMoney: () => Promise<boolean>;
  activeDispute: () => Promise<boolean>;
  /** A refund in flight, owed by a marker, or left to a person who has not answered. */
  refundInFlightOrOwed: () => Promise<boolean>;
  memberOverageUnpaid: () => Promise<boolean>;
  /** What the batched earnings still owe, when that is less than the payout was built for. */
  shortfall: () => Promise<{ owedPaise: number; expectedPaise: number } | null>;
}

export type PayoutSendHold =
  | "LIVE_PAYOUTS_OFF"
  | "PLATFORM_HOLD"
  | "DESTINATION_CHANGED"
  | "DISPUTE"
  | "REFUND"
  | "MEMBER_OVERAGE";

export type PayoutSendVerdict =
  | { kind: "send" }
  /** The payout stays where it is; a later pass decides again. */
  | { kind: "hold"; hold: PayoutSendHold; reason: string }
  /** The payout cannot be paid as built: fail it and return its earnings. */
  | {
      kind: "fail";
      cause: "DESTINATION_REFUSED" | "BEFORE_GO_LIVE" | "SHORTFALL";
      reason: string;
      owedPaise?: number;
      expectedPaise?: number;
    };

/**
 * The one gate every send passes, first or retried, on both rails. The order is
 * fixed and each check is read only when the ones before it pass.
 */
export async function decidePayoutSend(
  checks: PayoutSendChecks,
): Promise<PayoutSendVerdict> {
  const hold = (h: PayoutSendHold, reason: string): PayoutSendVerdict => ({
    kind: "hold",
    hold: h,
    reason,
  });
  if (!checks.livePayoutsEnabled) {
    return hold("LIVE_PAYOUTS_OFF", "live payouts are switched off");
  }
  if (await checks.platformHeld()) {
    return hold("PLATFORM_HOLD", "the platform holds this payout");
  }
  const destination = await checks.destination();
  if (destination.kind === "refused") {
    return {
      kind: "fail",
      cause: "DESTINATION_REFUSED",
      reason: destination.reason,
    };
  }
  if (destination.kind === "changed") {
    return hold("DESTINATION_CHANGED", destination.reason);
  }
  // Practice money never becomes payable, so the payout fails and its real earnings go to the next batch.
  if (await checks.practiceMoney()) {
    return {
      kind: "fail",
      cause: "BEFORE_GO_LIVE",
      reason: BEFORE_GO_LIVE_REASON,
    };
  }
  if (await checks.activeDispute()) {
    return hold("DISPUTE", "an earning's payment has a live dispute");
  }
  if (await checks.refundInFlightOrOwed()) {
    return hold(
      "REFUND",
      "an earning's payment has a refund in flight, owed or left to a person",
    );
  }
  if (await checks.memberOverageUnpaid()) {
    return hold(
      "MEMBER_OVERAGE",
      "an earning's payment has a member overage still unpaid",
    );
  }
  const short = await checks.shortfall();
  if (short) {
    return {
      kind: "fail",
      cause: "SHORTFALL",
      reason: `SHORTFALL_BEFORE_DISBURSEMENT: earnings owe ${short.owedPaise}p < batched ${short.expectedPaise}p`,
      ...short,
    };
  }
  return { kind: "send" };
}

/** The longest failure reason a payout row keeps. */
const FAILURE_REASON_MAX = 500;

/** Why a payout that may have been sent waits for a person instead of being sent again or failed. */
export type PayoutParkCause =
  | "RETRY_CEILING"
  | "KEY_WINDOW_PASSED"
  | "NO_FIRST_SUBMISSION_DATE"
  | "DESTINATION_CHANGED"
  | "DESTINATION_REFUSED"
  | "SHORTFALL"
  | "BEFORE_GO_LIVE"
  /** The row carries a gateway payout id the gateway says it does not know. */
  | "UNKNOWN_GATEWAY_ID"
  /** The RazorpayX debit account changed after the payout was first sent, so a lookup or a retry now asks the wrong account. */
  | "DEBIT_ACCOUNT_CHANGED"
  /** No debit account was on record when the payout was staged, so the account a lookup or a retry would ask cannot be shown to be the one it was sent from. */
  | "DEBIT_ACCOUNT_UNVERIFIED";

/** What one retry in place of a staged payout did. */
export type StagedPayoutRetry =
  | { kind: "sent"; providerPayoutId: string }
  /** A staged amount of zero moves no cash and completes locally. */
  | { kind: "completed" }
  /** Nothing moved and nothing was released; `hold` names a gate that lifts on its own, absent for an unknown send outcome. */
  | { kind: "held"; reason: string; hold?: PayoutSendHold }
  /** Left PROCESSING with its earnings linked for a person to resolve; `first` only on the pass that parked it. */
  | { kind: "parked"; first: boolean; cause?: PayoutParkCause }
  /** No longer an unsent PROCESSING payout, or another run took this attempt: nothing was done. */
  | { kind: "moved" };

/**
 * RazorpayX keeps an idempotency key for seven days. No retry in place is sent
 * later than six days after the first submission, so a re-send can never
 * create a second payout under a key the gateway has forgotten.
 */
export const RETRY_IN_PLACE_WINDOW_MS = 6 * 24 * 60 * 60 * 1000;

/** The payouts parked for a person, on either rail: `needsReconciliationAt` is the mark, and no job sends, judges, fails or releases them. */
export const PARKED_PAYOUT_WHERE = {
  status: "PROCESSING",
  needsReconciliationAt: { not: null },
} as const;

/** A payout no person is waiting on: the only kind our own judgement may fail, complete, re-arm or send again. */
export const NOT_PARKED = { needsReconciliationAt: null } as const;

/** What a parked payout's `failureReason` tells the operator: the cause, then what the last attempt recorded. Text only; the mark is the column. */
export function parkedPayoutReason(
  cause: PayoutParkCause,
  detail: string,
  lastReason: string | null,
): string {
  const head = `NEEDS_RECONCILIATION ${cause}: ${detail}`;
  return (lastReason ? `${head} | ${lastReason}` : head).slice(
    0,
    FAILURE_REASON_MAX,
  );
}

/**
 * Why a staged payout must be parked before any gate is read, or null when it
 * may still be sent again: it has no first-submission date, the gateway's key
 * window has passed, or it has used its sends.
 */
export function stagedRetryParkCause(
  payout: { retryCount: number; tdsDeductedAt: Date | null },
  now: number = Date.now(),
): { cause: PayoutParkCause; detail: string } | null {
  if (!payout.tdsDeductedAt) {
    return {
      cause: "NO_FIRST_SUBMISSION_DATE",
      detail: "the payout carries no first-submission date to bound a retry by",
    };
  }
  if (now - payout.tdsDeductedAt.getTime() > RETRY_IN_PLACE_WINDOW_MS) {
    return {
      cause: "KEY_WINDOW_PASSED",
      detail: `first submitted ${payout.tdsDeductedAt.toISOString()}, more than six days ago`,
    };
  }
  if (retryCeilingReached(payout.retryCount)) {
    return {
      cause: "RETRY_CEILING",
      detail: `the gateway held nothing for it after ${PAYOUT_CONSTANTS.MAX_RETRY_ATTEMPTS} sends`,
    };
  }
  return null;
}

/**
 * Why a reference lookup or a retry of a staged payout may not run under the
 * RazorpayX debit account configured now: the account its first send recorded
 * is another one, or none was recorded. Null when the two match.
 */
export function debitAccountDoubt(
  recorded: string | null,
  configured: string | null,
): {
  cause: "DEBIT_ACCOUNT_CHANGED" | "DEBIT_ACCOUNT_UNVERIFIED";
  detail: string;
} | null {
  if (recorded && recorded === configured) return null;
  return recorded
    ? {
        cause: "DEBIT_ACCOUNT_CHANGED",
        detail:
          "this payout was first sent under a RazorpayX debit account other than the one configured now; a lookup or a retry under it proves nothing",
      }
    : {
        cause: "DEBIT_ACCOUNT_UNVERIFIED",
        detail:
          "this payout records no RazorpayX debit account for its first send; a lookup or a retry under the account configured now proves nothing",
      };
}

/** What an operator found for a parked payout, with the reason the audit row keeps. */
export type ParkedPayoutResolution =
  | { outcome: "NOT_PAID"; reason: string }
  | { outcome: "PAID"; gatewayPayoutId: string; reason: string };

/** The payout is not parked for a person (never was, or another writer moved it first). */
export class PayoutNotParkedError extends Error {
  readonly code = "PAYOUT_NOT_PARKED";
  constructor(message = "This payout is not waiting for reconciliation.") {
    super(message);
    this.name = "PayoutNotParkedError";
  }
}

/** The gateway payout id an operator gave is already bound to another payout. */
export class GatewayPayoutAlreadyBoundError extends Error {
  readonly code = "GATEWAY_PAYOUT_ALREADY_BOUND";
  constructor() {
    super("That gateway payout id is already bound to another payout.");
    this.name = "GatewayPayoutAlreadyBoundError";
  }
}

/** The gateway's own answer about a payout id stops an operator's finding from being applied. */
export class ParkedPayoutGatewayCheckError extends Error {
  constructor(
    readonly code:
      | "GATEWAY_KNOWS_PAYOUT"
      | "GATEWAY_PAYOUT_UNKNOWN"
      | "GATEWAY_UNREADABLE"
      | "GATEWAY_PAYOUT_AMOUNT_MISMATCH"
      | "GATEWAY_PAYOUT_CURRENCY_MISMATCH"
      | "GATEWAY_PAYOUT_REFERENCE_MISMATCH"
      | "GATEWAY_PAYOUT_REFERENCE_MISSING"
      | "GATEWAY_PAYOUT_DESTINATION_MISMATCH"
      | "GATEWAY_PAYOUT_DESTINATION_MISSING"
      | "GATEWAY_PAYOUT_DESTINATION_UNKNOWN"
      | "PAYOUT_SENT_UNDER_ANOTHER_DEBIT_ACCOUNT"
      | "PAYOUT_PREDATES_SEND_EVIDENCE",
    message: string,
  ) {
    super(message);
    this.name = "ParkedPayoutGatewayCheckError";
  }
}

/** What the gateway holds under a payout id an operator names. */
export type GatewayPayoutFacts =
  | { known: false }
  | {
      known: true;
      amountPaise: number | null;
      currency: string | null;
      referenceId: string | null;
      fundAccountId: string | null;
    };

/**
 * An operator binds a gateway payout to a parked payout only on positive
 * evidence that it is that payout: its reference is this payout's id, its
 * amount the staged amount, its currency the payout's, and its fund account the
 * one the first send went to. Anything unknown on either side refuses.
 */
export function assertGatewayPayoutIsOurs(
  facts: GatewayPayoutFacts,
  ours: {
    payoutId: string;
    stagedAmountPaise: number | null;
    currency: string;
    /** `sentFundAccountId`: null when the first send recorded none. */
    firstSendFundAccountId: string | null;
  },
): void {
  if (!facts.known) {
    throw new ParkedPayoutGatewayCheckError(
      "GATEWAY_PAYOUT_UNKNOWN",
      "RazorpayX does not know that payout id, so it was not bound.",
    );
  }
  if (!facts.referenceId) {
    throw new ParkedPayoutGatewayCheckError(
      "GATEWAY_PAYOUT_REFERENCE_MISSING",
      "That RazorpayX payout carries no reference, so nothing shows it was sent for this payout; it was not bound.",
    );
  }
  if (facts.referenceId !== ours.payoutId) {
    throw new ParkedPayoutGatewayCheckError(
      "GATEWAY_PAYOUT_REFERENCE_MISMATCH",
      "The reference of that RazorpayX payout names another payout, so it was not bound.",
    );
  }
  if (
    ours.stagedAmountPaise === null ||
    facts.amountPaise !== ours.stagedAmountPaise
  ) {
    throw new ParkedPayoutGatewayCheckError(
      "GATEWAY_PAYOUT_AMOUNT_MISMATCH",
      "The amount of that RazorpayX payout differs from the amount this payout was staged with, so it was not bound.",
    );
  }
  if (facts.currency?.toUpperCase() !== ours.currency.toUpperCase()) {
    throw new ParkedPayoutGatewayCheckError(
      "GATEWAY_PAYOUT_CURRENCY_MISMATCH",
      "The currency of that RazorpayX payout differs from this payout's, so it was not bound.",
    );
  }
  if (!facts.fundAccountId) {
    throw new ParkedPayoutGatewayCheckError(
      "GATEWAY_PAYOUT_DESTINATION_MISSING",
      "RazorpayX does not say which fund account that payout went to, so it was not bound.",
    );
  }
  if (!ours.firstSendFundAccountId) {
    throw new ParkedPayoutGatewayCheckError(
      "GATEWAY_PAYOUT_DESTINATION_UNKNOWN",
      "This payout's first send recorded no fund account, so the destination of that RazorpayX payout cannot be checked and it was not bound.",
    );
  }
  if (facts.fundAccountId !== ours.firstSendFundAccountId) {
    throw new ParkedPayoutGatewayCheckError(
      "GATEWAY_PAYOUT_DESTINATION_MISMATCH",
      "That RazorpayX payout went to a fund account other than the one this payout was first sent to, so it was not bound.",
    );
  }
}

/** Whether a status read shows the gateway knows a payout id; a read that failed shows nothing. */
export function gatewayKnowsPayout(
  read: PayoutStatusRead,
): "KNOWN" | "UNKNOWN" | "UNREADABLE" {
  if (read.kind !== "HOLD") return "KNOWN";
  if (read.why === "UNKNOWN_STATUS" || read.why === "NOT_INR") return "KNOWN";
  return read.why === "UNKNOWN_ID" ? "UNKNOWN" : "UNREADABLE";
}

/**
 * True when a payout with this many retries behind it has used its sends
 * (`PAYOUT_CONSTANTS.MAX_RETRY_ATTEMPTS`, the first included): on a fresh
 * "none" it fails and returns its earnings instead of being sent again.
 */
export function retryCeilingReached(retryCount: number): boolean {
  return retryCount + 1 >= PAYOUT_CONSTANTS.MAX_RETRY_ATTEMPTS;
}

/**
 * Why a payout failed at the retry ceiling: what the last attempt recorded,
 * then the ceiling. The earlier text is trimmed so the ceiling is always kept.
 */
export function retryCeilingReason(lastReason: string | null): string {
  const ceiling = `never reached the gateway after ${PAYOUT_CONSTANTS.MAX_RETRY_ATTEMPTS} attempts`;
  if (!lastReason) return `Payout ${ceiling}`;
  const room = FAILURE_REASON_MAX - ceiling.length - 3;
  return `${lastReason.slice(0, room)} | ${ceiling}`;
}
