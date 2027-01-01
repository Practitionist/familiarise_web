/**
 * What an organisation's owners and managers are told about credit that left by another way than their next invoice:
 * staff sent it back, or the gateway refunded money that had already gone back as credit. A bell and an email each,
 * to the members who are still active; a closed organisation has no pages, so its notice opens their dashboard.
 */
import type { OrgStatus } from "@prisma/client";

import { EMAIL_BUDGET_MS } from "@/lib/email/config";
import {
  MONEY_EMAIL_TYPES,
  type OrgBillingEmailArgs,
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
import type { CreditOfInvoice } from "@/lib/payments/billing/invoice-balance";
import { SETTLEMENT_CURRENCY } from "@/lib/payments/settlement-currency";
import type { Tx } from "@/lib/prisma";
import { getAppUrl } from "@/lib/url";
import { formatCurrencyAmount } from "@/utils/formatting";

export interface CreditNotices {
  bells: StagedTrigger[];
  emails: StagedRecipientEmail[];
}

const inr = (paise: number) => formatCurrencyAmount(paise, SETTLEMENT_CURRENCY);

/** The page of an organisation's billing a notice opens; a closed one has no pages, so its reader's own dashboard. */
export const billingNoticeUrl = (
  organizationId: string,
  status: OrgStatus,
  page: string,
): string =>
  status === "DEACTIVATED"
    ? `${getAppUrl()}/dashboard`
    : `${getAppUrl()}/dashboard/organization/${organizationId}/billing${page}`;

/** Stages one bell and one email for each active owner and manager, in the transaction that moved the money. */
async function stageCreditNotices(
  tx: Tx,
  organizationId: string,
  notice: {
    title: string;
    content: string;
    /** What happened, once: the notice goes out once for it. */
    dedupeKey: string;
    page: string;
    email: Omit<
      OrgBillingEmailArgs,
      | "recipientUserIds"
      | "organizationId"
      | "orgName"
      | "dashboardUrl"
      | "currency"
    >;
  },
): Promise<CreditNotices> {
  const notices: CreditNotices = { bells: [], emails: [] };
  const roster = await rosterForOrg(organizationId, VISIBILITY_ROLES, tx);
  if (roster.length === 0) return notices;
  const org = await tx.organization.findUniqueOrThrow({
    where: { id: organizationId },
    select: { name: true, status: true },
  });
  const dashboardUrl = billingNoticeUrl(
    organizationId,
    org.status,
    notice.page,
  );
  for (const userId of roster) {
    const bell = await stageBell(tx, {
      workflowId: NOVU_WORKFLOWS.GENERAL_ANNOUNCEMENT,
      recipients: [userId],
      payload: {
        title: notice.title,
        content: notice.content,
        linkUrl: dashboardUrl,
      },
      dedupeKey: `${notice.dedupeKey}:${userId}`,
      entityRef: `organization:${organizationId}`,
    });
    if (bell) notices.bells.push(bell);
  }
  notices.emails = await stageOrgBillingEmail(tx, {
    ...notice.email,
    recipientUserIds: roster,
    organizationId,
    orgName: org.name,
    currency: SETTLEMENT_CURRENCY,
    dashboardUrl,
  });
  return notices;
}

/** Where the refunded money had already gone, in the reader's words. */
const alreadyWent = ({
  given,
  sent,
}: Pick<CreditOfInvoice, "given" | "sent">) =>
  [
    ...(given.length > 0
      ? [`lowered invoice ${given.map((use) => use.invoiceNumber).join(", ")}`]
      : []),
    ...(sent.length > 0 ? ["gone back to you by bank transfer"] : []),
  ].join(" and ");

/** The organisation hears that we refunded money it had already had back, so its invoice is due again. */
export function stageRefundedTwiceNotices(
  tx: Tx,
  organizationId: string,
  refund: {
    refundId: string;
    invoiceId: string;
    invoiceNumber: string;
    twicePaise: number;
    /** What the invoice asks for now; nothing when other credit covered it. */
    owedPaise: number;
    credit: Pick<CreditOfInvoice, "given" | "sent">;
  },
): Promise<CreditNotices> {
  const { invoiceId, invoiceNumber, twicePaise, owedPaise } = refund;
  const went = alreadyWent(refund.credit);
  const again = `By mistake, we refunded ${inr(twicePaise)} of your payment for it after that money had already ${went}`;
  const due =
    owedPaise === twicePaise
      ? "So that amount is due again."
      : `So your organisation now owes ${inr(owedPaise)} for it.`;
  return stageCreditNotices(tx, organizationId, {
    title:
      owedPaise > 0
        ? `Invoice ${invoiceNumber} is due again`
        : `We refunded part of invoice ${invoiceNumber} twice`,
    content:
      owedPaise > 0
        ? `${again}. ${due}`
        : `${again}. Your organisation’s other credit covers it, so you owe nothing.`,
    dedupeKey: `credit-refunded-twice:${refund.refundId}`,
    page: `/invoices/${invoiceId}`,
    email: {
      kind: "INVOICE_REFUNDED_TWICE",
      amountPaise: twicePaise,
      owedPaise,
      refundedAfter: went,
      invoiceId,
      invoiceNumber,
    },
  });
}

/** The organisation hears that its unused credit was sent back. */
export const stageCreditSentNotices = (
  tx: Tx,
  organizationId: string,
  sent: { amountPaise: number; bankReference: string },
): Promise<CreditNotices> =>
  stageCreditNotices(tx, organizationId, {
    title: "We sent your credit back",
    content: `We sent your organisation ${inr(sent.amountPaise)} by bank transfer, reference ${sent.bankReference}: credit from its invoices that no next invoice will use.`,
    dedupeKey: `credit-sent:${organizationId}:${sent.bankReference}`,
    page: "",
    email: {
      kind: "CREDIT_SENT_BACK",
      amountPaise: sent.amountPaise,
      bankReference: sent.bankReference,
    },
  });

/** After commit; a failed send leaves its outbox row for the relays. */
export async function attemptCreditNotices(
  notices: CreditNotices,
  budgetMs: number = EMAIL_BUDGET_MS.WEBHOOK,
): Promise<void> {
  await Promise.allSettled([
    ...notices.bells.map((bell) => attemptTrigger(bell)),
    attemptStaged(
      notices.emails,
      MONEY_EMAIL_TYPES.ORG_BILLING_RECEIPT,
      budgetMs,
    ),
  ]);
}
