"use client";

/** The invoices raised under one contract, for a role that reads billing. */
import { EmptyState } from "@/components/dashboard/EmptyState";
import { LinkRow } from "@/components/dashboard/LinkRow";
import { Panel, PanelLink, PanelRows } from "@/components/dashboard/Panel";
import { StatusBadge } from "@/components/dashboard/StatusBadge";
import { longDay, rupees } from "@/lib/dashboard/org-commerce/days";
import {
  ORG_INVOICE_STATUS_LABEL,
  SETTLED_BY_CREDIT_NOTE_LABEL,
} from "@/lib/labels/org-labels";
import type { Tone } from "@/lib/ui/tone";
import { invoiceNumberText } from "@/lib/payments/billing/draft-number";
import type { ContractPage } from "../contract-api";

type Invoice = NonNullable<ContractPage["invoices"]>[number];

const TONE: Record<Invoice["status"], Tone> = {
  DRAFT: "neutral",
  ISSUED: "info",
  PAID: "success",
  OVERDUE: "critical",
  VOID: "neutral",
  CANCELLED: "neutral",
};

export function ContractInvoices({
  orgId,
  invoices,
  count,
}: Readonly<{ orgId: string; invoices: Invoice[]; count: number }>) {
  const billing = `/dashboard/organization/${orgId}/billing`;
  return (
    <Panel
      title="Invoices under it"
      count={count}
      action={
        count > invoices.length && (
          <PanelLink href={billing}>All in Billing</PanelLink>
        )
      }
    >
      {invoices.length === 0 ? (
        <EmptyState
          className="px-5"
          title="No invoices yet"
          description="Invoices raised under this contract are listed here."
        />
      ) : (
        <PanelRows>
          {invoices.map((i) => (
            <LinkRow
              key={i.id}
              href={`${billing}/invoices/${i.id}`}
              title={invoiceNumberText(i.invoiceNumber)}
              detail={
                i.issuedAt
                  ? `Sent ${longDay(i.issuedAt)}, due ${longDay(i.dueDate)}`
                  : `Due ${longDay(i.dueDate)}`
              }
            >
              <span className="flex items-center justify-end gap-3">
                <span className="text-sm font-semibold tabular-nums">
                  {rupees(i.totalPaise)}
                </span>
                <StatusBadge
                  label={
                    i.settledByCreditNote
                      ? SETTLED_BY_CREDIT_NOTE_LABEL
                      : ORG_INVOICE_STATUS_LABEL[i.status]
                  }
                  tone={TONE[i.status]}
                  size="sm"
                />
              </span>
            </LinkRow>
          ))}
        </PanelRows>
      )}
    </Panel>
  );
}
