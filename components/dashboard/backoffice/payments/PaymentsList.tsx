"use client";

import { PaymentStatus } from "@prisma/client";
import { useMemo } from "react";
import { z } from "zod";

import { useBackofficeCapability } from "@/components/dashboard/backoffice/BackofficeCapabilityProvider";
import { DateRangeInputs } from "@/components/dashboard/backoffice/DateRangeInputs";
import { ExportCsvButton } from "@/components/dashboard/backoffice/ExportCsvButton";
import {
  MONEY_PAGE_SIZE,
  useMoneyList,
  type MoneyListParams,
} from "@/components/dashboard/backoffice/money/useMoneyList";
import {
  ShortcutsSheet,
  type Shortcut,
} from "@/components/dashboard/backoffice/ShortcutsSheet";
import { EmptyState, NoResults } from "@/components/dashboard/EmptyState";
import { FilterBar, TOOLBAR_FILTERS } from "@/components/dashboard/FilterBar";
import { TablePagination } from "@/components/dashboard/TablePagination";
import { ResponsiveTable } from "@/components/ui/responsive-table";
import type { ListDateRange } from "@/lib/backoffice/list-date-range";
import {
  PAYMENT_TYPES,
  paymentListPageSchema,
  type PaymentListItem,
  type PaymentType,
} from "@/lib/backoffice/money-list-schemas";

import { paymentColumns } from "./payment-columns";

const PAYMENTS_ENDPOINT = "/api/admin/payments";
const ALL = "all";
const FILTER_KEYS = ["status", "type"] as const;

const statusParam = z.nativeEnum(PaymentStatus).nullable().catch(null);
const typeParam = z.enum(PAYMENT_TYPES).nullable().catch(null);

const STATUS_OPTIONS = [
  { value: ALL, label: "All statuses" },
  { value: "PENDING", label: "Pending" },
  { value: "SUCCEEDED", label: "Succeeded" },
  { value: "FAILED", label: "Failed" },
  { value: "EXPIRED", label: "Expired" },
];

const TYPE_LABEL: Record<PaymentType, string> = {
  one_off: "One-off",
  mentorship: "Mentorship",
  org_funded: "Organisation-funded",
};
const TYPE_OPTIONS = [
  { value: ALL, label: "All types" },
  ...PAYMENT_TYPES.map((type) => ({ value: type, label: TYPE_LABEL[type] })),
];

const SHORTCUTS: readonly Shortcut[] = [
  { keys: "j", does: "Next payment" },
  { keys: "k", does: "Previous payment" },
  { keys: "Enter", does: "Open the payment" },
  { keys: "?", does: "Show this list" },
];

/** The list endpoint's filters for what the URL holds; the CSV export sends the same. */
function paymentRequest(
  list: MoneyListParams,
  day: ListDateRange,
): URLSearchParams {
  const status = statusParam.parse(list.filters.status ?? null);
  const type = typeParam.parse(list.filters.type ?? null);
  const params = new URLSearchParams();
  if (status) params.set("status", status);
  if (type) params.set("type", type);
  if (list.q) params.set("search", list.q);
  if (day.from) params.set("from", day.from);
  if (day.to) params.set("to", day.to);
  return params;
}

const allOrNull = (value: string) => (value === ALL ? null : value);

/** Every payment, newest first; each row opens the payment's own page. */
export function PaymentsList() {
  const { basePath, can } = useBackofficeCapability();
  const canOpenUsers = can("users.read");
  const paymentHref = (payment: PaymentListItem) =>
    `${basePath}/payments/${payment.id}`;
  const payments = useMoneyList({
    endpoint: PAYMENTS_ENDPOINT,
    queryKey: "operator-payments",
    filterKeys: FILTER_KEYS,
    schema: paymentListPageSchema,
    failure: "Failed to fetch payments",
    toRequest: paymentRequest,
    rowsOf: (page) => page.payments,
    totalOf: (page) => page.total,
    rowHref: paymentHref,
  });
  const { list, day } = payments;
  const columns = useMemo(
    () => paymentColumns({ basePath, canOpenUsers }),
    [basePath, canOpenUsers],
  );
  const filtered = payments.filterParams.size > 0;

  return (
    <div className="space-y-4">
      <ResponsiveTable<PaymentListItem>
        toolbar={
          <div className="flex flex-wrap items-start justify-between gap-2">
            <FilterBar
              className={TOOLBAR_FILTERS}
              search={{
                label: "Search payments",
                placeholder: "Id, exact email or amount",
                value: list.q,
                onChange: list.setQ,
              }}
              selects={[
                {
                  key: "status",
                  label: "Status",
                  value: statusParam.parse(list.filters.status ?? null) ?? ALL,
                  options: STATUS_OPTIONS,
                  onChange: (value) =>
                    list.setFilter("status", allOrNull(value)),
                },
                {
                  key: "type",
                  label: "Type",
                  value: typeParam.parse(list.filters.type ?? null) ?? ALL,
                  options: TYPE_OPTIONS,
                  onChange: (value) => list.setFilter("type", allOrNull(value)),
                },
              ]}
              canClear={filtered}
              onClear={payments.clear}
            >
              <DateRangeInputs
                value={day}
                onChange={(side, value) => list.setFilter(side, value)}
              />
            </FilterBar>
            <ExportCsvButton
              endpoint={PAYMENTS_ENDPOINT}
              filters={payments.filterParams}
            />
          </div>
        }
        columns={columns}
        rows={payments.rows}
        getRowId={(payment) => payment.id}
        getRowHref={paymentHref}
        currentRowId={payments.currentRowId}
        isLoading={payments.isLoading}
        error={payments.isError}
        onRetry={() => void payments.refetch()}
        empty={
          filtered ? (
            <NoResults onClear={payments.clear} />
          ) : (
            <EmptyState title="No payments yet" />
          )
        }
      />
      {payments.total > 0 && (
        <TablePagination
          page={list.page}
          pageSize={MONEY_PAGE_SIZE}
          total={payments.total}
          onPageChange={list.setPage}
        />
      )}
      <ShortcutsSheet
        open={payments.helpOpen}
        onOpenChange={payments.setHelpOpen}
        shortcuts={SHORTCUTS}
      />
    </div>
  );
}
