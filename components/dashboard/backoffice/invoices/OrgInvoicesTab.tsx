"use client";

import { useQueryClient } from "@tanstack/react-query";
import { OrgInvoiceStatus } from "@prisma/client";
import Link from "next/link";
import { useState } from "react";
import { z } from "zod";

import { useBackofficeCapability } from "@/components/dashboard/backoffice/BackofficeCapabilityProvider";
import {
  Figures,
  RowActions,
} from "@/components/dashboard/backoffice/money/money-parts";
import { useMoneyList } from "@/components/dashboard/backoffice/money/useMoneyList";
import { OrgInvoiceDialog } from "@/components/dashboard/backoffice/organizations/OrgInvoiceDialog";
import { ListRow } from "@/components/dashboard/backoffice/record-parts";
import type { Shortcut } from "@/components/dashboard/backoffice/ShortcutsSheet";
import { StatusBadge } from "@/components/dashboard/StatusBadge";
import { Button } from "@/components/ui/button";
import {
  orgInvoiceListPageSchema,
  type OrgInvoiceListItem,
} from "@/lib/backoffice/invoice-list-schemas";
import {
  ORG_INVOICE_STATUS,
  orgInvoiceBadge,
} from "@/lib/labels/backoffice-labels";
import { OperatorTime } from "@/lib/time/operator-time";
import { formatCurrencyAmount } from "@/utils/formatting";

import {
  ALL_STATUSES,
  AmountsLine,
  CreditLines,
  INVOICE_FILTER_KEYS,
  INVOICES_ENDPOINT,
  InvoiceListView,
  invoiceRequest,
  PdfButton,
} from "./InvoiceListView";

const QUERY_KEY = "operator-invoices-b2b";

const statusParam = z.nativeEnum(OrgInvoiceStatus).nullable().catch(null);
const statusOf = (raw: string | null) => statusParam.parse(raw);

const STATUS_OPTIONS = [
  { value: ALL_STATUSES, label: "All invoices" },
  ...Object.values(OrgInvoiceStatus).map((status) => ({
    value: status,
    label: ORG_INVOICE_STATUS[status].label,
  })),
];

const SHORTCUTS: readonly Shortcut[] = [
  { keys: "j", does: "Next invoice" },
  { keys: "k", does: "Previous invoice" },
  { keys: "?", does: "Show this list" },
];

const orgRequest = invoiceRequest("b2b", statusOf);

/** The B2B tab filtered to overdue invoices, across every month. */
const overdueInvoicesHref = (basePath: string) =>
  `${basePath}/invoices?tab=b2b&status=${OrgInvoiceStatus.OVERDUE}`;

/** Shown only while an organisation invoice is overdue; links to exactly the invoices it counts. */
function OverdueLine({
  count,
  basePath,
}: Readonly<{ count: number; basePath: string }>) {
  if (count === 0) return null;
  return (
    <p className="text-sm">
      {count === 1 ? "1 invoice is late." : `${count} invoices are late.`}{" "}
      <Link
        href={overdueInvoicesHref(basePath)}
        className="font-medium underline underline-offset-4"
      >
        Show late ones
      </Link>
    </p>
  );
}

/** The statuses in which the buyer owes the invoice: raised and not yet settled, voided or refunded. */
const OWED_STATUSES: ReadonlySet<OrgInvoiceListItem["status"]> = new Set([
  "ISSUED",
  "OVERDUE",
]);

const owes = (invoice: OrgInvoiceListItem) =>
  OWED_STATUSES.has(invoice.status) && invoice.outstandingPaise > 0;

/** When it was sent, is due and was paid; a draft was only made. */
function InvoiceDates({ invoice }: Readonly<{ invoice: OrgInvoiceListItem }>) {
  return (
    <>
      {invoice.issuedAt ? "sent " : "made, not sent, "}
      <OperatorTime value={invoice.issuedAt ?? invoice.createdAt} kind="date" />
      {invoice.paidAt ? (
        <>
          {invoice.settledByCreditNote ? " · settled " : " · paid "}
          <OperatorTime value={invoice.paidAt} kind="date" />
        </>
      ) : (
        <>
          {" · due "}
          <OperatorTime value={invoice.dueDate} kind="date" />
        </>
      )}
    </>
  );
}

/** Invoices to organisations, newest first. Money that came by bank transfer is noted from here. */
export function OrgInvoicesTab() {
  const { basePath, can } = useBackofficeCapability();
  const canOpenOrganizations = can("organizations.manage");
  const canNote = can("invoices.manage");
  const queryClient = useQueryClient();
  const [noting, setNoting] = useState<OrgInvoiceListItem | null>(null);
  const invoices = useMoneyList({
    endpoint: INVOICES_ENDPOINT,
    queryKey: QUERY_KEY,
    filterKeys: INVOICE_FILTER_KEYS,
    schema: orgInvoiceListPageSchema,
    failure: "Failed to fetch invoices",
    toRequest: orgRequest,
    rowsOf: (page) => page.invoices,
    totalOf: (page) => page.total,
    rowHref: () => undefined,
  });

  return (
    <>
      <OverdueLine
        count={invoices.page?.overdueCount ?? 0}
        basePath={basePath}
      />
      <InvoiceListView<OrgInvoiceListItem>
        invoices={invoices}
        status={statusOf(invoices.list.filters.status ?? null)}
        statusOptions={STATUS_OPTIONS}
        searchPlaceholder="Invoice number, organisation or GSTIN"
        shortcuts={SHORTCUTS}
        about="What we bill organisations shows here."
      >
        {invoices.rows.map((invoice) => (
          <ListRow
            roomy
            key={invoice.id}
            href={
              canOpenOrganizations
                ? `${basePath}/organizations/${encodeURIComponent(invoice.organization.id)}`
                : undefined
            }
            current={invoice.id === invoices.currentRowId}
            title={invoice.organization.name}
            detail={
              <>
                <span className="block">
                  <span className="font-mono text-xs">
                    {invoice.invoiceNumber}
                  </span>{" "}
                  · <InvoiceDates invoice={invoice} /> ·{" "}
                  {invoice.gstin ? `GSTIN ${invoice.gstin}` : "no GSTIN"}
                </span>
                <AmountsLine invoice={invoice} format={formatCurrencyAmount} />
                <CreditLines
                  taken={invoice.creditTaken}
                  sent={invoice.creditSent}
                />
              </>
            }
            meta={
              <Figures
                amount={formatCurrencyAmount(
                  invoice.totalPaise,
                  invoice.currency,
                )}
                hint={
                  owes(invoice) &&
                  `${formatCurrencyAmount(invoice.outstandingPaise, invoice.currency)} owed`
                }
              >
                <StatusBadge {...orgInvoiceBadge(invoice)} />
              </Figures>
            }
            actions={
              <RowActions width="lg">
                {canNote && owes(invoice) && (
                  <Button variant="outline" onClick={() => setNoting(invoice)}>
                    Note a transfer
                  </Button>
                )}
                {canNote && invoice.status === "DRAFT" && (
                  <Button variant="outline" onClick={() => setNoting(invoice)}>
                    Send it
                  </Button>
                )}
                <PdfButton
                  href={invoice.pdfUrl}
                  invoiceNumber={invoice.invoiceNumber}
                />
              </RowActions>
            }
          />
        ))}
      </InvoiceListView>
      {noting && (
        <OrgInvoiceDialog
          orgId={noting.organization.id}
          orgName={noting.organization.name}
          invoice={noting}
          startWith={noting.status === "DRAFT" ? "" : "transfer"}
          onDone={() =>
            void queryClient.invalidateQueries({ queryKey: [QUERY_KEY] })
          }
          onClose={() => setNoting(null)}
        />
      )}
    </>
  );
}
