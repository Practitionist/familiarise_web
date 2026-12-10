"use client";

import { OrgInvoiceStatus } from "@prisma/client";
import Link from "next/link";
import { useMemo } from "react";
import { z } from "zod";

import { useBackofficeCapability } from "@/components/dashboard/backoffice/BackofficeCapabilityProvider";
import { useMoneyList } from "@/components/dashboard/backoffice/money/useMoneyList";
import type { Shortcut } from "@/components/dashboard/backoffice/ShortcutsSheet";
import {
  orgInvoiceListPageSchema,
  type OrgInvoiceListItem,
} from "@/lib/backoffice/invoice-list-schemas";
import { ORG_INVOICE_STATUS } from "@/lib/labels/backoffice-labels";

import { orgInvoiceColumns } from "./invoice-columns";
import {
  ALL_STATUSES,
  INVOICE_FILTER_KEYS,
  INVOICES_ENDPOINT,
  InvoiceListView,
  invoiceRequest,
} from "./InvoiceListView";

const statusParam = z.nativeEnum(OrgInvoiceStatus).nullable().catch(null);
const statusOf = (raw: string | null) => statusParam.parse(raw);

const STATUS_OPTIONS = [
  { value: ALL_STATUSES, label: "All statuses" },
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
      {count === 1 ? "1 invoice is overdue." : `${count} invoices are overdue.`}{" "}
      <Link
        href={overdueInvoicesHref(basePath)}
        className="font-medium underline underline-offset-4"
      >
        Show overdue
      </Link>
    </p>
  );
}

/** Invoices issued to organisations, newest first. */
export function OrgInvoicesTab() {
  const { basePath, can } = useBackofficeCapability();
  const canOpenOrganizations = can("organizations.manage");
  const invoices = useMoneyList({
    endpoint: INVOICES_ENDPOINT,
    queryKey: "operator-invoices-b2b",
    filterKeys: INVOICE_FILTER_KEYS,
    schema: orgInvoiceListPageSchema,
    failure: "Failed to fetch invoices",
    toRequest: orgRequest,
    rowsOf: (page) => page.invoices,
    totalOf: (page) => page.total,
    rowHref: () => undefined,
  });
  const columns = useMemo(
    () => orgInvoiceColumns({ basePath, canOpenOrganizations }),
    [basePath, canOpenOrganizations],
  );

  return (
    <InvoiceListView<OrgInvoiceListItem>
      invoices={invoices}
      status={statusOf(invoices.list.filters.status ?? null)}
      statusOptions={STATUS_OPTIONS}
      searchPlaceholder="Invoice number, organisation or GSTIN"
      columns={columns}
      shortcuts={SHORTCUTS}
      lead={
        <OverdueLine
          count={invoices.page?.overdueCount ?? 0}
          basePath={basePath}
        />
      }
    />
  );
}
