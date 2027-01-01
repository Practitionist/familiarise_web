/**
 * What an organisation's owners and managers are told about a bank dispute on money it paid us: a bell when the bank
 * asks, when it decides and when we learn what it took, and an email when the organisation owes money again.
 */
import { EMAIL_BUDGET_MS } from "@/lib/email/config";
import {
  MONEY_EMAIL_TYPES,
  stageOrgBillingEmail,
} from "@/lib/email/senders/money";
import {
  attemptStaged,
  type StagedRecipientEmail,
} from "@/lib/email/send-to-recipients";
import { attemptTrigger, type StagedTrigger } from "@/lib/novu/outbox";
import { rosterForOrg, VISIBILITY_ROLES } from "@/lib/novu/org-workflows";
import { stageBell } from "@/lib/novu/stage-bell";
import { NOVU_WORKFLOWS } from "@/lib/novu/workflows";
import { SETTLEMENT_CURRENCY } from "@/lib/payments/settlement-currency";
import type { Tx } from "@/lib/prisma";
import { getAppUrl } from "@/lib/url";
import { formatCurrencyAmount } from "@/utils/formatting";

import type { BookedLoss, ReceiptDispute } from "./receipt-dispute";

export interface ReceiptDisputeNotices {
  bells: StagedTrigger[];
  emails: StagedRecipientEmail[];
}

type NoticeStage =
  | { stage: "OPENED"; heldPaise: number }
  | { stage: "KEPT" }
  | { stage: "AMOUNT_UNKNOWN" }
  | ({ stage: "LOST" } & BookedLoss);

const inr = (paise: number) => formatCurrencyAmount(paise, SETTLEMENT_CURRENCY);

const PAUSED =
  "New bookings on your organisation’s account are paused until it’s paid. Sessions already booked still happen.";

/** An organisation that moved off the wallet can add nothing to it, so it pays by bank transfer. */
const paysFromWallet = ({ organization }: ReceiptDispute) =>
  organization?.billingAccount?.fundingSource === "WALLET";

/** The disputed payment, after "the": what it was for, never the bank's words. */
function subjectOf(dispute: ReceiptDispute): string {
  const amount = inr(dispute.amountPaise);
  const invoice = dispute.invoiceReceipt?.invoice.invoiceNumber;
  return invoice
    ? `${amount} payment for invoice ${invoice}`
    : `${amount} wallet top-up`;
}

/** The bell's words for each stage. */
export function receiptDisputeWords(
  dispute: ReceiptDispute,
  notice: NoticeStage,
): { title: string; content: string } {
  const subject = subjectOf(dispute);
  if (notice.stage === "OPENED") {
    const held =
      notice.heldPaise > 0
        ? ` ${inr(notice.heldPaise)} in your wallet is on hold until the bank decides.`
        : "";
    return {
      title: "Your bank is asking about a payment",
      content: `Someone told your bank that the ${subject} was wrong. We’ll answer the bank for you.${held}`,
    };
  }
  if (notice.stage === "KEPT") {
    return {
      title: "Your bank has decided",
      content: `The ${subject} stands, and nothing changes for you.${dispute.walletTopUp ? " Any money on hold for it is yours to use again." : ""}`,
    };
  }
  if (notice.stage === "AMOUNT_UNKNOWN") {
    return {
      title: "Your bank has decided about a payment",
      content: `It closed its dispute about the ${subject}, and hasn’t told us yet how much money it took back. New bookings on your organisation’s account are paused until we know. Sessions already booked still happen.`,
    };
  }
  if (dispute.invoiceReceipt) {
    const { invoiceNumber } = dispute.invoiceReceipt.invoice;
    const { appliedPaise, owedPaise } = notice;
    if (owedPaise === 0) {
      return {
        title: "Your bank took back an invoice payment",
        content: `Your bank took back ${inr(appliedPaise)} you had paid for invoice ${invoiceNumber}. Your organisation’s credit covers it, so you owe nothing.`,
      };
    }
    const due =
      owedPaise === appliedPaise
        ? "so that amount is due again"
        : `so your organisation now owes ${inr(owedPaise)} for it`;
    return {
      title: `Invoice ${invoiceNumber} is due again`,
      content: `Your bank took back ${inr(appliedPaise)} you had paid for it, ${due}. ${PAUSED}`,
    };
  }
  const taken = `Your bank took back ${inr(notice.appliedPaise)} you had added to your wallet.`;
  if (notice.owedPaise === 0) {
    return {
      title: "Your bank took back a wallet top-up",
      content: `${taken} It came out of your wallet, so you owe nothing.`,
    };
  }
  const left =
    notice.fromWalletPaise > 0
      ? `${inr(notice.fromWalletPaise)} came out of your wallet and your organisation owes ${inr(notice.owedPaise)}.`
      : `None of it could come out of your wallet, so your organisation owes ${inr(notice.owedPaise)}.`;
  return {
    title: "Your bank took back a wallet top-up",
    content: `${taken} ${left} ${
      paysFromWallet(dispute)
        ? "Add money to your wallet to pay it."
        : "Pay it by bank transfer, and ask us where to send it."
    } ${PAUSED}`,
  };
}

/** Stages the notices in the settlement's transaction; a held capture names no organisation, so nobody is told. */
export async function stageReceiptDisputeNotice(
  tx: Tx,
  dispute: ReceiptDispute,
  notice: NoticeStage,
  out: ReceiptDisputeNotices,
): Promise<void> {
  const { organizationId, organization, invoiceReceipt } = dispute;
  if (!organizationId || !organization) return;
  const roster = await rosterForOrg(organizationId, VISIBILITY_ROLES, tx);
  if (roster.length === 0) return;
  const billing = `${getAppUrl()}/dashboard/organization/${organizationId}/billing`;
  const dashboardUrl = invoiceReceipt
    ? `${billing}/invoices/${invoiceReceipt.invoiceId}`
    : paysFromWallet(dispute)
      ? `${billing}?tab=wallet`
      : billing;
  const { title, content } = receiptDisputeWords(dispute, notice);
  for (const userId of roster) {
    const bell = await stageBell(tx, {
      workflowId: NOVU_WORKFLOWS.GENERAL_ANNOUNCEMENT,
      recipients: [userId],
      payload: { title, content, linkUrl: dashboardUrl },
      dedupeKey: `receipt-dispute:${dispute.id}:${notice.stage}:${userId}`,
      entityRef: `dispute:${dispute.disputeId}`,
    });
    if (bell) out.bells.push(bell);
  }
  if (notice.stage !== "LOST" || notice.owedPaise === 0) return;
  out.emails.push(
    ...(await stageOrgBillingEmail(tx, {
      recipientUserIds: roster,
      organizationId,
      orgName: organization.name,
      kind: invoiceReceipt ? "INVOICE_DUE_AGAIN" : "WALLET_TOPUP_TAKEN_BACK",
      paysByTransfer: !invoiceReceipt && !paysFromWallet(dispute),
      amountPaise: notice.appliedPaise,
      owedPaise: notice.owedPaise,
      currency: SETTLEMENT_CURRENCY,
      invoiceId: invoiceReceipt?.invoiceId ?? null,
      invoiceNumber: invoiceReceipt?.invoice.invoiceNumber ?? null,
      dashboardUrl,
    })),
  );
}

/** After commit; a failed send leaves its outbox row for the relays. */
export async function attemptReceiptDisputeNotices(
  notices: ReceiptDisputeNotices,
): Promise<void> {
  await Promise.allSettled([
    ...notices.bells.map((bell) => attemptTrigger(bell)),
    attemptStaged(
      notices.emails,
      MONEY_EMAIL_TYPES.ORG_BILLING_RECEIPT,
      EMAIL_BUDGET_MS.WEBHOOK,
    ),
  ]);
}
