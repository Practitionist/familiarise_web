"use client";

/**
 * Billing › Not invoiced yet: every charge and payment on what the organisation
 * owes, from the ledger, one page at a time. A booking shows here before it is on
 * an invoice.
 */
import { useRouter } from "next/navigation";
import { useTransition } from "react";

import { EmptyState } from "@/components/dashboard/EmptyState";
import { ErrorState } from "@/components/dashboard/ErrorState";
import { Facts, Refreshing } from "@/components/dashboard/form/parts";
import { Panel, PanelRow, PanelRows } from "@/components/dashboard/Panel";
import { TablePagination } from "@/components/dashboard/TablePagination";
import { rupees } from "@/lib/dashboard/org-commerce/days";
import type {
  OrgReceivablePosting,
  OrgReceivablesPayload,
} from "@/lib/data/org-receivables";
import { SETTLED_BY_CREDIT_NOTE_LABEL } from "@/lib/labels/org-labels";
import type { OrgInvoiceStatus } from "./billing-api";
import { ZonedDay } from "./ZonedDay";

function whatMoved(p: OrgReceivablePosting): string {
  if (p.movement === "CLEARED") {
    return p.invoiceId || !p.paymentId ? "Payment received" : "Taken off";
  }
  return p.appointmentId ? "Session booked" : "Charge";
}

const INVOICE_WORD: Record<OrgInvoiceStatus, string> = {
  DRAFT: "not sent yet",
  ISSUED: "to pay",
  OVERDUE: "late",
  PAID: "paid",
  REFUNDED: "refunded",
  VOID: "cancelled",
  CANCELLED: "cancelled",
};

/** The invoice a charge is on and where it stands; a draft's number comes only to a role that sees drafts. */
function where(p: OrgReceivablePosting): string | null {
  if (!p.invoiceStatus) return p.awaitingInvoice ? "not invoiced yet" : null;
  const word = p.invoiceSettledByCreditNote
    ? SETTLED_BY_CREDIT_NOTE_LABEL.toLowerCase()
    : INVOICE_WORD[p.invoiceStatus];
  return p.invoiceNumber
    ? `invoice ${p.invoiceNumber}, ${word}`
    : "on an invoice not sent yet";
}

export function AccruedUsagePanel({
  receivables,
}: Readonly<{ receivables: OrgReceivablesPayload | null }>) {
  const router = useRouter();
  const [loading, start] = useTransition();
  if (!receivables) {
    return (
      <ErrorState
        title="We couldn’t load the charges"
        description="Nothing has changed. Reload the page to try again."
      />
    );
  }
  return (
    <>
      <Facts
        items={[
          {
            label: "Not paid yet",
            value: rupees(receivables.outstandingPaise),
            hint: "On an invoice or not",
          },
          { label: "Charged so far", value: rupees(receivables.accruedPaise) },
          { label: "Paid so far", value: rupees(receivables.clearedPaise) },
        ]}
      />
      <Panel title="Charges" count={receivables.totalPostings}>
        {receivables.postings.length === 0 ? (
          <EmptyState
            className="px-5"
            title="Nothing charged yet"
            description="Each booking shows here first, and moves onto an invoice at the start of the next month."
          />
        ) : (
          <>
            <p className="border-b border-border px-4 py-3 text-sm text-muted-foreground sm:px-5">
              Each booking shows here first, and moves onto an invoice at the
              start of the next month.
            </p>
            <Refreshing when={loading}>
              <PanelRows>
                {receivables.postings.map((p) => (
                  <PanelRow
                    key={p.entryId}
                    title={whatMoved(p)}
                    detail={
                      <>
                        <ZonedDay at={p.postedAt} />
                        {where(p) && ` · ${where(p)}`}
                      </>
                    }
                    status={
                      <span className="text-sm font-semibold tabular-nums">
                        {p.movement === "CLEARED" && "−"}
                        {rupees(p.amountPaise)}
                      </span>
                    }
                  />
                ))}
              </PanelRows>
            </Refreshing>
          </>
        )}
        {receivables.totalPostings > receivables.pageSize && (
          <TablePagination
            className="border-t border-border px-4 py-3 sm:px-5"
            page={receivables.page}
            pageSize={receivables.pageSize}
            total={receivables.totalPostings}
            onPageChange={(page) =>
              start(() =>
                router.push(`?tab=usage&page=${page}`, { scroll: false }),
              )
            }
          />
        )}
      </Panel>
    </>
  );
}
