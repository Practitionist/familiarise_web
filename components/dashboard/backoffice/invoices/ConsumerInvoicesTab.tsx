"use client";

import { z } from "zod";

import { useBackofficeCapability } from "@/components/dashboard/backoffice/BackofficeCapabilityProvider";
import { Figures } from "@/components/dashboard/backoffice/money/money-parts";
import { useMoneyList } from "@/components/dashboard/backoffice/money/useMoneyList";
import { ListRow } from "@/components/dashboard/backoffice/record-parts";
import type { Shortcut } from "@/components/dashboard/backoffice/ShortcutsSheet";
import { StatusBadge } from "@/components/dashboard/StatusBadge";
import {
  CONSUMER_INVOICE_STATUSES,
  consumerInvoiceListPageSchema,
  type ConsumerInvoiceListItem,
  type CreditNoteRef,
} from "@/lib/backoffice/invoice-list-schemas";
import { formatPerson } from "@/lib/backoffice/person";
import {
  CONSUMER_INVOICE_STATUS,
  consumerInvoiceStatus,
} from "@/lib/labels/backoffice-labels";
import { SESSION_TYPE_LABEL } from "@/lib/labels/org-labels";
import { OperatorTime } from "@/lib/time/operator-time";
import { formatCurrencyAmountDroppingZeroFraction } from "@/utils/formatting";

import {
  ALL_STATUSES,
  AmountsLine,
  INVOICE_FILTER_KEYS,
  INVOICES_ENDPOINT,
  InvoiceListView,
  invoiceRequest,
  PdfButton,
} from "./InvoiceListView";

const statusParam = z.enum(CONSUMER_INVOICE_STATUSES).nullable().catch(null);
const statusOf = (raw: string | null) => statusParam.parse(raw);

const STATUS_OPTIONS = [
  { value: ALL_STATUSES, label: "All invoices" },
  ...CONSUMER_INVOICE_STATUSES.map((status) => ({
    value: status,
    label: CONSUMER_INVOICE_STATUS[status].label,
  })),
];

const SHORTCUTS: readonly Shortcut[] = [
  { keys: "j", does: "Next invoice" },
  { keys: "k", does: "Previous invoice" },
  { keys: "Enter", does: "Open the payment" },
  { keys: "?", does: "Show this list" },
];

const consumerRequest = invoiceRequest("b2c", statusOf);

/** The credit notes raised against the invoice, and whether each gave the tax back. */
function CreditNotes({ notes }: Readonly<{ notes: readonly CreditNoteRef[] }>) {
  return notes.map((note) => (
    <span key={note.number} className="block">
      Reversed by credit note{" "}
      <span className="font-mono text-xs">{note.number}</span>
      {note.commercial ? ", too late to give the tax back" : ", tax given back"}
    </span>
  ));
}

/** Invoices to learners, newest first; each row opens the payment it bills. */
export function ConsumerInvoicesTab() {
  const { basePath } = useBackofficeCapability();
  const paymentHref = (invoice: ConsumerInvoiceListItem) =>
    `${basePath}/payments/${invoice.paymentId}`;
  const invoices = useMoneyList({
    endpoint: INVOICES_ENDPOINT,
    queryKey: "operator-invoices-b2c",
    filterKeys: INVOICE_FILTER_KEYS,
    schema: consumerInvoiceListPageSchema,
    failure: "Failed to fetch invoices",
    toRequest: consumerRequest,
    rowsOf: (page) => page.invoices,
    totalOf: (page) => page.total,
    rowHref: paymentHref,
  });

  return (
    <InvoiceListView<ConsumerInvoiceListItem>
      invoices={invoices}
      status={statusOf(invoices.list.filters.status ?? null)}
      statusOptions={STATUS_OPTIONS}
      searchPlaceholder="Invoice number, buyer name or email"
      shortcuts={SHORTCUTS}
      about="Each payment’s tax invoice shows here once it is made."
    >
      {invoices.rows.map((invoice) => (
        <ListRow
          roomy
          key={invoice.id}
          href={paymentHref(invoice)}
          current={invoice.id === invoices.currentRowId}
          title={formatPerson(invoice.buyer).primary}
          detail={
            <>
              <span className="block">
                <span className="font-mono text-xs">
                  {invoice.invoiceNumber}
                </span>{" "}
                · <OperatorTime value={invoice.issuedAt} kind="date" />
                {invoice.booking &&
                  ` · ${SESSION_TYPE_LABEL[invoice.booking.type]}: ${invoice.booking.title}`}
              </span>
              <AmountsLine invoice={invoice} />
              <CreditNotes notes={invoice.creditNotes} />
            </>
          }
          meta={
            <Figures
              amount={formatCurrencyAmountDroppingZeroFraction(
                invoice.totalPaise,
                invoice.currency,
              )}
            >
              <StatusBadge {...consumerInvoiceStatus(invoice.status)} />
            </Figures>
          }
          actions={
            <PdfButton
              href={invoice.pdfUrl}
              invoiceNumber={invoice.invoiceNumber}
            />
          }
        />
      ))}
    </InvoiceListView>
  );
}
