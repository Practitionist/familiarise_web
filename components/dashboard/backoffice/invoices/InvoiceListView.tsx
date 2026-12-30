"use client";

import type { ReactNode } from "react";
import type { z } from "zod";

import { ExportCsvButton } from "@/components/dashboard/backoffice/ExportCsvButton";
import { MonthInput } from "@/components/dashboard/backoffice/MonthInput";
import { ListTools } from "@/components/dashboard/backoffice/money/money-parts";
import {
  MONEY_PAGE_SIZE,
  type MoneyListParams,
  type useMoneyList,
} from "@/components/dashboard/backoffice/money/useMoneyList";
import { ListPanel } from "@/components/dashboard/backoffice/record-parts";
import {
  ShortcutsSheet,
  type Shortcut,
} from "@/components/dashboard/backoffice/ShortcutsSheet";
import { EmptyState, NoResults } from "@/components/dashboard/EmptyState";
import { FilterBar, type FilterOption } from "@/components/dashboard/FilterBar";
import { Button } from "@/components/ui/button";
import type { InvoiceScope } from "@/lib/backoffice/invoice-list-filters";
import { readListMonth } from "@/lib/backoffice/list-date-range";
import { longDay } from "@/lib/dashboard/org-commerce/days";
import {
  formatCurrencyAmount,
  formatCurrencyAmountDroppingZeroFraction,
} from "@/utils/formatting";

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

interface StatedAmounts {
  taxableValuePaise: number;
  cgstPaise: number;
  sgstPaise: number;
  igstPaise: number;
  currency: string;
}

/** What the invoice is made of, as stored on it: nothing here adds or derives a figure. */
export function AmountsLine({
  invoice,
  format = formatCurrencyAmountDroppingZeroFraction,
}: Readonly<{ invoice: StatedAmounts; format?: typeof formatCurrencyAmount }>) {
  const money = (paise: number) => format(paise, invoice.currency);
  const taxes: [string, number][] = [
    ["CGST", invoice.cgstPaise],
    ["SGST", invoice.sgstPaise],
    ["IGST", invoice.igstPaise],
  ];
  const charged = taxes.filter(([, paise]) => paise !== 0);
  return (
    <span className="block tabular-nums">
      {money(invoice.taxableValuePaise)} before tax
      {charged.length === 0
        ? " · no GST"
        : charged.map(([name, paise]) => ` · ${name} ${money(paise)}`)}
    </span>
  );
}

/** What earlier invoices' credit paid of it and which they were, and what of its own credit was sent back; nothing when neither. */
export function CreditLines({
  taken,
  sent,
}: Readonly<{
  taken: { invoiceNumber: string; amountPaise: number }[];
  sent: { amountPaise: number; reference: string; sentOn: string }[];
}>) {
  return (
    <>
      {taken.length > 0 && (
        <span className="block tabular-nums">
          Credit from earlier invoices:{" "}
          {taken
            .map(
              (use) =>
                `${formatCurrencyAmount(use.amountPaise, "INR")} from ${use.invoiceNumber}`,
            )
            .join(", ")}
        </span>
      )}
      {sent.length > 0 && (
        <span className="block tabular-nums">
          Credit sent back by bank transfer:{" "}
          {sent
            .map(
              (s) =>
                `${formatCurrencyAmount(s.amountPaise, "INR")} on ${longDay(s.sentOn)}, reference ${s.reference}`,
            )
            .join("; ")}
        </span>
      )}
    </>
  );
}

/** Opens the document; an invoice still being written has none. */
export function PdfButton({
  href,
  invoiceNumber,
}: Readonly<{ href: string | null; invoiceNumber: string }>) {
  if (!href) return null;
  return (
    <Button variant="ghost" asChild>
      <a
        href={href}
        target="_blank"
        rel="noopener noreferrer"
        aria-label={`Download PDF for ${invoiceNumber}`}
      >
        PDF
      </a>
    </Button>
  );
}

/**
 * One invoice tab: search, a status and a month in the URL, the rows, their
 * pages and the CSV of everything the filters match.
 */
export function InvoiceListView<Row extends { id: string }>({
  invoices,
  status,
  statusOptions,
  searchPlaceholder,
  shortcuts,
  about,
  children,
}: Readonly<{
  invoices: ReturnType<typeof useMoneyList<z.ZodTypeAny, Row>>;
  /** The status the URL names, already checked against this tab's own. */
  status: string | null;
  statusOptions: FilterOption[];
  searchPlaceholder: string;
  shortcuts: readonly Shortcut[];
  /** What the empty list says will show there. */
  about: string;
  /** The rows. */
  children: ReactNode;
}>) {
  const { list } = invoices;
  const month = readListMonth(list.filters.month ?? null);
  const filtered = Boolean(list.q || status || month);

  return (
    <>
      <ListPanel
        filters={
          <ListTools
            filters={
              <FilterBar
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
            }
            download={
              <ExportCsvButton
                endpoint={INVOICES_ENDPOINT}
                filters={invoices.filterParams}
              />
            }
          />
        }
        loading={invoices.isLoading}
        failed={invoices.isError}
        onRetry={() => void invoices.refetch()}
        errorTitle="Invoices could not be loaded"
        isEmpty={invoices.rows.length === 0}
        empty={
          filtered ? (
            <NoResults onClear={invoices.clear} />
          ) : (
            <EmptyState title="No invoices yet" description={about} />
          )
        }
        pagination={{
          page: list.page,
          pageSize: MONEY_PAGE_SIZE,
          total: invoices.total,
          onPageChange: list.setPage,
        }}
      >
        {children}
      </ListPanel>
      <ShortcutsSheet
        open={invoices.helpOpen}
        onOpenChange={invoices.setHelpOpen}
        shortcuts={shortcuts}
      />
    </>
  );
}
