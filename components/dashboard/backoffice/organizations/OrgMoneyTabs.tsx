"use client";

import { useState } from "react";

import { useBackofficeCapability } from "@/components/dashboard/backoffice/BackofficeCapabilityProvider";
import { PersonLink } from "@/components/dashboard/backoffice/PersonLink";
import { SectionTable } from "@/components/dashboard/backoffice/users/SectionTable";
import { StatusBadge } from "@/components/dashboard/StatusBadge";
import { Button } from "@/components/ui/button";
import type { ResponsiveColumn } from "@/components/ui/responsive-table";
import type {
  OrgInvoiceRow,
  OrgPaymentRow,
  OrgPayoutRow,
} from "@/lib/backoffice/org-detail-schemas";
import { orgInvoiceStatus } from "@/lib/labels/backoffice-labels";
import {
  paymentStatusBadge,
  payoutStatusBadge,
} from "@/lib/labels/session-labels";
import { OperatorTime } from "@/lib/time/operator-time";
import { formatCurrencyAmount } from "@/utils/formatting";

import { orgInvoicesListHref, orgPayoutsListHref } from "./org-detail-links";
import { OrgInvoiceDialog } from "./OrgInvoiceDialog";
import { useOrgSection } from "./useOrgSection";

const INVOICE_COLUMNS: ResponsiveColumn<OrgInvoiceRow>[] = [
  {
    key: "number",
    header: "Invoice",
    primary: true,
    cell: (invoice) => (
      <span className="font-medium [overflow-wrap:anywhere]">
        {invoice.invoiceNumber}
      </span>
    ),
  },
  {
    key: "status",
    header: "Status",
    cell: (invoice) => <StatusBadge {...orgInvoiceStatus(invoice.status)} />,
  },
  {
    key: "total",
    header: "Total",
    className: "tabular-nums",
    cell: (invoice) =>
      formatCurrencyAmount(invoice.totalPaise, invoice.currency),
  },
  {
    key: "issued",
    header: "Issued",
    className: "whitespace-nowrap",
    cell: (invoice) => (
      <OperatorTime value={invoice.issuedAt} kind="date" fallback="Draft" />
    ),
  },
  {
    key: "due",
    header: "Due",
    className: "whitespace-nowrap",
    cell: (invoice) => <OperatorTime value={invoice.dueDate} kind="date" />,
  },
];

function invoiceRowAction(onOpen: (id: string) => void) {
  return (invoice: OrgInvoiceRow) => (
    <Button
      variant="outline"
      className="min-h-10"
      aria-label={`Open invoice ${invoice.invoiceNumber}`}
      onClick={() => onOpen(invoice.id)}
    >
      Open
    </Button>
  );
}

/** The ten invoices raised most recently, with a link to all of them in Invoices & tax. */
export function OrgInvoicesTab({
  orgId,
  orgName,
}: Readonly<{ orgId: string; orgName: string }>) {
  const { basePath, can } = useBackofficeCapability();
  const invoices = useOrgSection(orgId, "invoices");
  const [openId, setOpenId] = useState<string | null>(null);
  const open = invoices.data?.rows.find((row) => row.id === openId);
  return (
    <>
      <SectionTable<OrgInvoiceRow>
        columns={INVOICE_COLUMNS}
        rows={invoices.data?.rows ?? []}
        getRowId={(invoice) => invoice.id}
        rowActions={invoiceRowAction(setOpenId)}
        isLoading={invoices.isPending}
        isError={invoices.isError}
        onRetry={() => void invoices.refetch()}
        emptyTitle="No invoices"
        seeAll={
          can("invoices.read")
            ? {
                label: "See all in Invoices & tax",
                href: orgInvoicesListHref(basePath, orgName),
              }
            : null
        }
      />
      {open && (
        <OrgInvoiceDialog
          orgId={orgId}
          orgName={orgName}
          invoice={open}
          onClose={() => setOpenId(null)}
          onDone={() => void invoices.refetch()}
        />
      )}
    </>
  );
}

function PayerCell({ payment }: Readonly<{ payment: OrgPaymentRow }>) {
  const { basePath, can } = useBackofficeCapability();
  return (
    <PersonLink
      person={payment.payer}
      basePath={basePath}
      canOpenUsers={can("users.read")}
    />
  );
}

const PAYMENT_COLUMNS: ResponsiveColumn<OrgPaymentRow>[] = [
  {
    key: "amount",
    header: "Amount",
    primary: true,
    className: "tabular-nums",
    cell: (payment) =>
      formatCurrencyAmount(payment.amountPaise, payment.currency),
  },
  {
    key: "payer",
    header: "Paid by",
    cell: (payment) => <PayerCell payment={payment} />,
  },
  {
    key: "status",
    header: "Status",
    cell: (payment) => (
      <StatusBadge {...paymentStatusBadge(payment.paymentStatus)} />
    ),
  },
  {
    key: "when",
    header: "Date",
    cell: (payment) => <OperatorTime value={payment.createdAt} />,
  },
];

/** The ten most recent payments made under the organisation; a row opens the payment. */
export function OrgPaymentsTab({ orgId }: Readonly<{ orgId: string }>) {
  const { basePath, can } = useBackofficeCapability();
  const payments = useOrgSection(orgId, "payments");
  return (
    <SectionTable<OrgPaymentRow>
      columns={PAYMENT_COLUMNS}
      rows={payments.data?.rows ?? []}
      getRowId={(payment) => payment.id}
      getRowHref={
        can("payments.read")
          ? (payment) =>
              `${basePath}/payments/${encodeURIComponent(payment.id)}`
          : undefined
      }
      isLoading={payments.isPending}
      isError={payments.isError}
      onRetry={() => void payments.refetch()}
      emptyTitle="No payments"
    />
  );
}

const PAYOUT_COLUMNS: ResponsiveColumn<OrgPayoutRow>[] = [
  {
    key: "amount",
    header: "Amount",
    primary: true,
    className: "tabular-nums",
    cell: (payout) => formatCurrencyAmount(payout.amountPaise, payout.currency),
  },
  {
    key: "status",
    header: "Status",
    cell: (payout) => <StatusBadge {...payoutStatusBadge(payout.status)} />,
  },
  {
    key: "period",
    header: "Period",
    className: "whitespace-nowrap",
    cell: (payout) => (
      <>
        <OperatorTime value={payout.periodStart} kind="date" /> to{" "}
        <OperatorTime value={payout.periodEnd} kind="date" />
      </>
    ),
  },
  {
    key: "created",
    header: "Created",
    cell: (payout) => <OperatorTime value={payout.createdAt} />,
  },
  {
    key: "sent",
    header: "Sent",
    cell: (payout) => (
      <OperatorTime value={payout.processedAt} fallback="Not sent" />
    ),
  },
];

/** The ten most recent payouts to the organisation, with a link to all of them on the Payouts page. */
export function OrgPayoutsTab({ orgId }: Readonly<{ orgId: string }>) {
  const { basePath, can } = useBackofficeCapability();
  const payouts = useOrgSection(orgId, "payouts");
  return (
    <SectionTable<OrgPayoutRow>
      columns={PAYOUT_COLUMNS}
      rows={payouts.data?.rows ?? []}
      getRowId={(payout) => payout.id}
      isLoading={payouts.isPending}
      isError={payouts.isError}
      onRetry={() => void payouts.refetch()}
      emptyTitle="No payouts"
      seeAll={
        can("payouts.manage")
          ? {
              label: "See all in Payouts",
              href: orgPayoutsListHref(basePath, orgId),
            }
          : null
      }
    />
  );
}
