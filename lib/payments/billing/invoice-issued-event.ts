import { dispatchWebhookEvent } from "@/lib/enterprise/outbound-webhooks/dispatch";
import type { Tx } from "@/lib/prisma";
import { withSettlementCurrency } from "@/lib/payments/settlement-currency";

export type InvoiceIssuedFacts = {
  invoiceId: string;
  invoiceNumber: string;
  totalPaise: number;
  dueDate: Date;
  purchaseOrderId: string | null;
  contractId: string | null;
};

/** What unused credit of earlier invoices paid of it at issue, and what that left. */
export type IssueCredit = { creditPaise: number; toPayPaise: number };

/** The one `invoice.issued` payload every producer sends; its total names the settlement currency. */
export function invoiceIssuedPayload(facts: InvoiceIssuedFacts & IssueCredit) {
  return withSettlementCurrency({
    invoiceId: facts.invoiceId,
    invoiceNumber: facts.invoiceNumber,
    totalPaise: facts.totalPaise,
    creditPaise: facts.creditPaise,
    amountDuePaise: facts.toPayPaise,
    dueDate: facts.dueDate.toISOString(),
    purchaseOrderId: facts.purchaseOrderId,
    contractId: facts.contractId,
  });
}

/** Stages `invoice.issued` for the org's subscribed endpoints in the issuing transaction. */
export function dispatchInvoiceIssued(
  tx: Tx,
  organizationId: string,
  facts: InvoiceIssuedFacts & IssueCredit,
) {
  return dispatchWebhookEvent({
    prisma: tx,
    organizationId,
    eventType: "invoice.issued",
    payload: invoiceIssuedPayload(facts),
  });
}
