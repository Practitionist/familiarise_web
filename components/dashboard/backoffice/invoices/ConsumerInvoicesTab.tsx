"use client";

import { useMemo } from "react";
import { z } from "zod";

import { useBackofficeCapability } from "@/components/dashboard/backoffice/BackofficeCapabilityProvider";
import { useMoneyList } from "@/components/dashboard/backoffice/money/useMoneyList";
import type { Shortcut } from "@/components/dashboard/backoffice/ShortcutsSheet";
import {
  CONSUMER_INVOICE_STATUSES,
  consumerInvoiceListPageSchema,
  type ConsumerInvoiceListItem,
} from "@/lib/backoffice/invoice-list-schemas";
import { CONSUMER_INVOICE_STATUS } from "@/lib/labels/backoffice-labels";

import { consumerInvoiceColumns } from "./invoice-columns";
import {
  ALL_STATUSES,
  INVOICE_FILTER_KEYS,
  INVOICES_ENDPOINT,
  InvoiceListView,
  invoiceRequest,
} from "./InvoiceListView";

const statusParam = z.enum(CONSUMER_INVOICE_STATUSES).nullable().catch(null);
const statusOf = (raw: string | null) => statusParam.parse(raw);

const STATUS_OPTIONS = [
  { value: ALL_STATUSES, label: "All statuses" },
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

/** Invoices issued to learners, newest first; each row opens the payment it bills. */
export function ConsumerInvoicesTab() {
  const { basePath, can } = useBackofficeCapability();
  const canOpenUsers = can("users.read");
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
  const columns = useMemo(
    () => consumerInvoiceColumns({ basePath, canOpenUsers }),
    [basePath, canOpenUsers],
  );

  return (
    <InvoiceListView<ConsumerInvoiceListItem>
      invoices={invoices}
      status={statusOf(invoices.list.filters.status ?? null)}
      statusOptions={STATUS_OPTIONS}
      searchPlaceholder="Invoice number, buyer name or email"
      columns={columns}
      getRowHref={paymentHref}
      shortcuts={SHORTCUTS}
    />
  );
}
