"use client";

import type { ReactNode } from "react";
import type { z } from "zod";

import { ExportCsvButton } from "@/components/dashboard/backoffice/ExportCsvButton";
import { MonthInput } from "@/components/dashboard/backoffice/MonthInput";
import {
  MONEY_PAGE_SIZE,
  type MoneyListParams,
  type useMoneyList,
} from "@/components/dashboard/backoffice/money/useMoneyList";
import {
  ShortcutsSheet,
  type Shortcut,
} from "@/components/dashboard/backoffice/ShortcutsSheet";
import { EmptyState, NoResults } from "@/components/dashboard/EmptyState";
import {
  FilterBar,
  TOOLBAR_FILTERS,
  type FilterOption,
} from "@/components/dashboard/FilterBar";
import { TablePagination } from "@/components/dashboard/TablePagination";
import {
  ResponsiveTable,
  type ResponsiveColumn,
} from "@/components/ui/responsive-table";
import type { InvoiceScope } from "@/lib/backoffice/invoice-list-filters";
import { readListMonth } from "@/lib/backoffice/list-date-range";

export const INVOICES_ENDPOINT = "/api/admin/invoices";
export const INVOICE_FILTER_KEYS = ["status", "month"] as const;
export const ALL_STATUSES = "ALL";

/**
 * The list endpoint's filters for what the URL holds; the CSV export sends the
 * same. `statusOf` drops a status the tab does not list.
 */
export function invoiceRequest(
  scope: InvoiceScope,
  statusOf: (raw: string | null) => string | null,
) {
  return (list: MoneyListParams): URLSearchParams => {
    const params = new URLSearchParams({ scope });
    const status = statusOf(list.filters.status ?? null);
    const month = readListMonth(list.filters.month ?? null);
    if (status) params.set("status", status);
    if (month) params.set("month", month);
    if (list.q) params.set("q", list.q);
    return params;
  };
}

/**
 * One invoice tab: search, a status and a month in the URL, the table, its
 * pages and the CSV of everything the filters match.
 */
export function InvoiceListView<Row extends { id: string }>({
  invoices,
  status,
  statusOptions,
  searchPlaceholder,
  columns,
  getRowHref,
  shortcuts,
  lead,
}: Readonly<{
  invoices: ReturnType<typeof useMoneyList<z.ZodTypeAny, Row>>;
  /** The status the URL names, already checked against this tab's own. */
  status: string | null;
  statusOptions: FilterOption[];
  searchPlaceholder: string;
  columns: ResponsiveColumn<Row>[];
  getRowHref?: (row: Row) => string;
  shortcuts: readonly Shortcut[];
  /** A line above the table, e.g. what is overdue. */
  lead?: ReactNode;
}>) {
  const { list } = invoices;
  const month = readListMonth(list.filters.month ?? null);
  const filtered = Boolean(list.q || status || month);

  return (
    <div className="space-y-4">
      {lead}
      <ResponsiveTable<Row>
        toolbar={
          <div className="flex flex-wrap items-start justify-between gap-2">
            <FilterBar
              className={TOOLBAR_FILTERS}
              search={{
                label: "Search invoices",
                placeholder: searchPlaceholder,
                value: list.q,
                onChange: list.setQ,
              }}
              selects={[
                {
                  key: "status",
                  label: "Status",
                  value: status ?? ALL_STATUSES,
                  options: statusOptions,
                  onChange: (value) =>
                    list.setFilter(
                      "status",
                      value === ALL_STATUSES ? null : value,
                    ),
                },
              ]}
              canClear={filtered}
              onClear={invoices.clear}
            >
              <MonthInput
                value={month}
                onChange={(value) => list.setFilter("month", value)}
              />
            </FilterBar>
            <ExportCsvButton
              endpoint={INVOICES_ENDPOINT}
              filters={invoices.filterParams}
            />
          </div>
        }
        columns={columns}
        rows={invoices.rows}
        getRowId={(invoice) => invoice.id}
        getRowHref={getRowHref}
        currentRowId={invoices.currentRowId}
        isLoading={invoices.isLoading}
        error={invoices.isError}
        onRetry={() => void invoices.refetch()}
        breakpoint="lg"
        empty={
          filtered ? (
            <NoResults onClear={invoices.clear} />
          ) : (
            <EmptyState title="No invoices yet" />
          )
        }
      />
      {invoices.total > 0 && (
        <TablePagination
          page={list.page}
          pageSize={MONEY_PAGE_SIZE}
          total={invoices.total}
          onPageChange={list.setPage}
        />
      )}
      <ShortcutsSheet
        open={invoices.helpOpen}
        onOpenChange={invoices.setHelpOpen}
        shortcuts={shortcuts}
      />
    </div>
  );
}
