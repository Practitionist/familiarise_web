/**
 * A refund staff paid from our own bank account because Razorpay would not send it. It settles the refund the payment
 * owes, in one transaction with everything a gateway refund reverses, and only its bank reference is kept.
 */
import { PaymentStatus, type Prisma, RefundStatus } from "@prisma/client";

import { OpsRefusal } from "@/lib/backoffice/ops-refusal-error";
import {
  CLASS_END_REFUND_KEY_PREFIX,
  isSessionRefundKey,
} from "@/lib/booking/class-series";
import { INCIDENT_REFUND_KEY_PREFIX } from "@/lib/booking/incident-keys";
import { goHref } from "@/lib/dashboard/go";
import { EMAIL_BUDGET_MS } from "@/lib/email/config";
import {
  MONEY_EMAIL_TYPES,
  stageRefundProcessedEmail,
} from "@/lib/email/senders/money";
import {
  attemptStaged,
  type StagedRecipientEmail,
} from "@/lib/email/send-to-recipients";
import { attemptTrigger, type StagedTrigger } from "@/lib/novu";
import { notifyRefundProcessed } from "@/lib/novu/service";
import { notificationScope } from "@/lib/novu/workflows";
import { isGoodwillOwedKey } from "@/lib/payments/billing/member-paid-record";
import { DISPUTE_INACTIVE_FOR_GATING } from "@/lib/payments/dispute-status";
import { fundingRailForIntent } from "@/lib/payments/funding-rail";
import { BANK_REFUND_PREFIX } from "@/lib/payments/refund-window";
import {
  disputeAwaitsFigure,
  REFUNDABLE_BALANCE_SELECT,
  refundableBalancePaise,
} from "@/lib/payments/refundable-balance";
import { SETTLEMENT_CURRENCY } from "@/lib/payments/settlement-currency";
import type { Tx } from "@/lib/prisma";
import { reverseCreditsForPayment } from "@/lib/referrals/service";
import { getAppUrl } from "@/lib/url";
import type { RefundMetadata, SeatIntent } from "@/schemas/refund-metadata";
import { formatCurrencyAmount } from "@/utils/formatting";

import { failedRefundOfKey } from "./failed-refund-debt";
import { MAX_REFUND_OWED_ATTEMPTS } from "./owed-refund-failure";
import { applyRefundCascade } from "./refund";
import { refundNoticeOverride } from "./refund-cause";
import { REFUND_OWED_SELECT, settleOwedByHand } from "./refund-owed";
import {
  seatIntentOf,
  type SeatDecision,
  settleRefundSeatTx,
  storedSeatIntent,
} from "./refund-seat";

/** What decides whether a payment's owed refund may be paid by bank; the list and the door read it alike. */
export const BANK_REFUND_SELECT = {
  amountPaise: true,
  paymentIntent: true,
  paymentStatus: true,
  refundOwedKey: true,
  refundOwedPaise: true,
  refundOwedAttempts: true,
  ...REFUNDABLE_BALANCE_SELECT,
} satisfies Prisma.PaymentSelect;

type BankRefundFacts = Prisma.Result<
  Tx["payment"],
  { select: typeof BANK_REFUND_SELECT },
  "findUniqueOrThrow"
>;

/** Why this payment's refund can't be paid by bank now, or how much it is. */
export function bankRefundDue(
  payment: BankRefundFacts,
): { paise: number } | { code: string; message: string } {
  if (
    !payment.refundOwedKey ||
    payment.paymentStatus !== PaymentStatus.SUCCEEDED
  ) {
    return {
      code: "NOTHING_TO_SEND",
      message:
        "No refund is owed on this payment now. Someone may have recorded it already.",
    };
  }
  if (fundingRailForIntent(payment.paymentIntent) !== "GATEWAY") {
    return {
      code: "NOT_PAID_BY_CARD",
      message:
        "No card or UPI paid for this, so its refund goes back to the organisation or as credits, never by bank.",
    };
  }
  if (payment.refunds.some((r) => r.status === RefundStatus.PENDING)) {
    return {
      code: "REFUND_STILL_PENDING",
      message:
        "A refund of this payment is still on its way at Razorpay. Paying by bank now could pay them twice. Wait until it has gone through or failed.",
    };
  }
  if (
    payment.disputes.some(
      (d) => !DISPUTE_INACTIVE_FOR_GATING.includes(d.status),
    )
  ) {
    return {
      code: "REFUND_BLOCKED_BY_DISPUTE",
      message:
        "The bank is deciding a dispute on this payment and may return the money itself. Wait for its decision.",
    };
  }
  if (payment.disputes.some(disputeAwaitsFigure)) {
    return {
      code: "DISPUTE_AWAITS_FIGURE",
      message:
        "Say first how much the bank took on this payment's dispute; the refund is then less by that.",
    };
  }
  if (payment.refundOwedAttempts < MAX_REFUND_OWED_ATTEMPTS) {
    return {
      code: "RAZORPAY_STILL_TRYING",
      message:
        "Razorpay is still being tried for this refund. It comes to you when no try is left.",
    };
  }
  const balancePaise = refundableBalancePaise(payment.amountPaise, payment);
  const paise = Math.min(payment.refundOwedPaise ?? balancePaise, balancePaise);
  return paise > 0
    ? { paise }
    : {
        code: "NOTHING_TO_SEND",
        message: "Everything on this payment has already gone back.",
      };
}

export interface BankRefundRecorded {
  status: "recorded" | "replayed";
  refundRowId: string;
  /** Attempted once the transaction has committed. */
  notices: { bell: StagedTrigger | null; emails: StagedRecipientEmail[] };
  seat: SeatDecision | null;
  payerUserId: string;
}

/** What the refund that failed asked of the seat; without one, what the owed refund's own drive would have. */
async function seatPolicyOf(
  tx: Tx,
  paymentId: string,
  owedKey: string,
): Promise<SeatIntent | undefined> {
  const failed = await failedRefundOfKey(tx, paymentId, owedKey);
  if (failed) return storedSeatIntent(failed.metadata);
  return seatIntentOf({
    keepSeat: isSessionRefundKey(owedKey),
    keepSeatIfPartial:
      owedKey.startsWith(INCIDENT_REFUND_KEY_PREFIX) ||
      owedKey.startsWith(CLASS_END_REFUND_KEY_PREFIX),
  });
}

/** Records the transfer once per bank reference; the caller's transaction must be Serializable. */
export async function recordBankRefundTx(
  tx: Tx,
  sent: {
    paymentId: string;
    amountPaise: number;
    bankReference: string;
    sentOn: string;
    actorUserId: string;
  },
): Promise<BankRefundRecorded> {
  const { paymentId, amountPaise, sentOn, actorUserId } = sent;
  const bankReference = sent.bankReference.trim().toUpperCase();
  const refundId = `${BANK_REFUND_PREFIX}${bankReference}`;
  const payment = await tx.payment.findUnique({
    where: { id: paymentId, deletedAt: null },
    select: {
      ...BANK_REFUND_SELECT,
      ...REFUND_OWED_SELECT,
      userId: true,
      organizationId: true,
      paymentGateway: true,
    },
  });
  if (!payment) {
    throw new OpsRefusal("NOT_FOUND", "This payment doesn't exist.", 404);
  }
  const known = await tx.refund.findUnique({
    where: { refundId },
    select: { id: true, paymentId: true, amountPaise: true },
  });
  if (known) {
    if (known.paymentId !== paymentId || known.amountPaise !== amountPaise) {
      throw new OpsRefusal(
        "REFERENCE_REUSED",
        "This bank reference is already recorded for another refund or amount.",
      );
    }
    return {
      status: "replayed",
      refundRowId: known.id,
      notices: { bell: null, emails: [] },
      seat: null,
      payerUserId: payment.userId,
    };
  }
  const due = bankRefundDue(payment);
  if ("code" in due) throw new OpsRefusal(due.code, due.message);
  if (amountPaise !== due.paise) {
    throw new OpsRefusal(
      "AMOUNT_CHANGED",
      `They are owed ${formatCurrencyAmount(due.paise, "INR")} now. Refresh the list, and record exactly what is owed.`,
    );
  }
  const settledOwed = await settleOwedByHand(tx, paymentId, {
    kind: "amount",
    handPaise: amountPaise,
    refundableBeforePaise: refundableBalancePaise(payment.amountPaise, payment),
  });
  if (!settledOwed) throw new OpsRefusal("NOTHING_TO_SEND", "Nothing is owed.");

  const seatIntent = await seatPolicyOf(tx, paymentId, settledOwed.key);
  const metadata: RefundMetadata = {
    initiatedByUserId: actorUserId,
    source: "bank-transfer",
    ...(seatIntent ? { seatIntent } : {}),
    settledOwed,
    bankReference,
    sentOn,
  };
  const refund = await tx.refund.create({
    data: {
      paymentId,
      amountPaise,
      reason: settledOwed.reason,
      status: RefundStatus.SUCCEEDED,
      refundId,
      dedupeKey: `ops:bank:${bankReference}`,
      purpose: isGoodwillOwedKey(settledOwed.key) ? "GOODWILL" : null,
      paymentGateway: payment.paymentGateway,
      metadata: metadata as Prisma.InputJsonValue,
    },
    select: { id: true },
  });
  await applyRefundCascade(tx, {
    paymentId,
    refundId: refund.id,
    amountPaise,
    reason: settledOwed.reason,
    initiatedByUserId: actorUserId,
  });
  await reverseCreditsForPayment(
    paymentId,
    tx,
    amountPaise,
    payment.amountPaise,
    refund.id,
  );
  const seat = await settleRefundSeatTx(tx, refund.id, { actorUserId });
  return {
    status: "recorded",
    refundRowId: refund.id,
    notices: await stageSentNotices(tx, payment, {
      paymentId,
      refundRowId: refund.id,
      amountPaise,
      reason: settledOwed.reason,
      bankReference,
    }),
    seat,
    payerUserId: payment.userId,
  };
}

/** The payer's bell and receipt, which say where the money went. */
async function stageSentNotices(
  tx: Tx,
  payer: { userId: string; organizationId: string | null },
  sent: {
    paymentId: string;
    refundRowId: string;
    amountPaise: number;
    reason: string;
    bankReference: string;
  },
): Promise<BankRefundRecorded["notices"]> {
  const note = `We sent it by bank transfer to the account or UPI ID you gave us, because it could not go back to the card or UPI you paid with. The bank reference is ${sent.bankReference}.`;
  const bell = await notifyRefundProcessed(
    payer.userId,
    {
      ...notificationScope(payer.organizationId),
      refundRowId: sent.refundRowId,
      amount: sent.amountPaise,
      currency: SETTLEMENT_CURRENCY,
      note,
      dashboardUrl: `${getAppUrl()}${goHref("client", "payments")}`,
    },
    {
      tx,
      entityRef: `payment:${sent.paymentId}`,
      required: refundNoticeOverride(sent.reason, payer.userId),
    },
  );
  const emails = await stageRefundProcessedEmail(tx, {
    userId: payer.userId,
    paymentId: sent.paymentId,
    amountPaise: sent.amountPaise,
    currency: SETTLEMENT_CURRENCY,
    reason: sent.reason,
    note,
  });
  return { bell: bell?.staged ?? null, emails };
}

/** Sends the notices and, when the refund ended the seat, closes its chat and call. */
export async function afterBankRefund(
  recorded: BankRefundRecorded,
): Promise<void> {
  const { notices, seat, payerUserId, refundRowId } = recorded;
  await Promise.allSettled([
    ...(notices.bell ? [attemptTrigger(notices.bell)] : []),
    attemptStaged(
      notices.emails,
      MONEY_EMAIL_TYPES.REFUND_PROCESSED,
      EMAIL_BUDGET_MS.REQUEST,
    ),
  ]);
  if (!seat?.revocationGeneration) return;
  const { revokeRefundedSeatAccess } =
    await import("@/lib/stream/access-revocation");
  await revokeRefundedSeatAccess(
    { refundId: refundRowId, payerUserId },
    seat.revocationGeneration,
  );
}
