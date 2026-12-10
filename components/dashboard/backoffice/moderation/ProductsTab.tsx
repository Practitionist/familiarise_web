"use client";

import { DigitalProductCategory, DigitalProductStatus } from "@prisma/client";
import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { formatDistanceToNow } from "date-fns";
import { z } from "zod";

import { useBackofficeCapability } from "@/components/dashboard/backoffice/BackofficeCapabilityProvider";
import { OrganizationOwner } from "@/components/dashboard/backoffice/OrganizationOwner";
import { PersonCell } from "@/components/dashboard/backoffice/PersonCell";
import {
  PRODUCT_STATUS,
  TAKEN_DOWN,
} from "@/components/dashboard/backoffice/products/product-labels";
import { AllCaughtUp, NoResults } from "@/components/dashboard/EmptyState";
import { FilterBar } from "@/components/dashboard/FilterBar";
import { usePageWithinTotal } from "@/components/dashboard/shared/paged-list-filters";
import { StatusBadge } from "@/components/dashboard/StatusBadge";
import { TablePagination } from "@/components/dashboard/TablePagination";
import {
  ResponsiveTable,
  type ResponsiveColumn,
} from "@/components/ui/responsive-table";
import { useListParams } from "@/hooks/useListParams";
import { readListBody } from "@/lib/backoffice/money-list-schemas";
import {
  DEFAULT_PRODUCT_VIEW,
  PRODUCT_VIEWS,
  backofficeProductsPageSchema,
  type BackofficeProductRow,
  type ProductView,
} from "@/lib/backoffice/product-list-schema";
import {
  DIGITAL_PRODUCT_CATEGORY_LABEL,
  formatRunningTime,
} from "@/lib/digital-products/constants";
import { formatFileSize } from "@/lib/documents/document-utils";
import { formatCurrencyAmount } from "@/utils/formatting";

export const PRODUCTS_QUERY_KEY = ["backoffice-products"] as const;

const ANY = "ANY";
const PRODUCT_FILTER_KEYS = ["view", "status", "category"] as const;

const viewParam = z.enum(PRODUCT_VIEWS).catch(DEFAULT_PRODUCT_VIEW);
const statusParam = z.nativeEnum(DigitalProductStatus).nullable().catch(null);
const categoryParam = z
  .nativeEnum(DigitalProductCategory)
  .nullable()
  .catch(null);

const VIEW_LABEL: Record<ProductView, string> = {
  reported: "Has open reports",
  reviewReported: "Has reported reviews",
  takenDown: "Taken down",
  all: "All products",
};
const VIEW_OPTIONS = PRODUCT_VIEWS.map((value) => ({
  value,
  label: VIEW_LABEL[value],
}));
const STATUS_OPTIONS = [
  { value: ANY, label: "Any status" },
  ...Object.entries(PRODUCT_STATUS).map(([value, s]) => ({
    value,
    label: s.label,
  })),
];
const CATEGORY_OPTIONS = [
  { value: ANY, label: "Any category" },
  ...Object.entries(DIGITAL_PRODUCT_CATEGORY_LABEL).map(([value, label]) => ({
    value,
    label,
  })),
];

const COLUMNS: ResponsiveColumn<BackofficeProductRow>[] = [
  {
    key: "product",
    header: "Product",
    primary: true,
    cell: (row) => (
      <span className="block min-w-0">
        <span className="block font-medium [overflow-wrap:anywhere]">
          {row.title}
        </span>
        <span className="block text-xs font-normal text-muted-foreground">
          {DIGITAL_PRODUCT_CATEGORY_LABEL[row.category]}
        </span>
      </span>
    ),
  },
  {
    key: "owner",
    header: "Owner",
    cell: (row) =>
      row.owner ? (
        <PersonCell person={row.owner} />
      ) : (
        <OrganizationOwner name={row.organizationName} />
      ),
  },
  {
    key: "openReports",
    header: "Open reports",
    className: "tabular-nums",
    cell: (row) => row.openReports,
  },
  {
    key: "oldestReport",
    header: "Oldest report",
    className: "whitespace-nowrap",
    cell: (row) =>
      row.oldestOpenReportAt
        ? formatDistanceToNow(new Date(row.oldestOpenReportAt))
        : "—",
  },
  {
    key: "status",
    header: "Status",
    cell: (row) => (
      <StatusBadge
        {...(row.takenDownAt ? TAKEN_DOWN : PRODUCT_STATUS[row.status])}
      />
    ),
  },
  {
    key: "price",
    header: "Price",
    className: "whitespace-nowrap tabular-nums",
    cell: (row) =>
      row.pricePaise === 0
        ? "Free"
        : formatCurrencyAmount(row.pricePaise, "INR"),
  },
  {
    key: "files",
    header: "Files",
    cell: (row) => (
      <>
        {row.fileCount} · {formatFileSize(row.totalBytes)}
        {row.videoSeconds !== null && (
          <span className="block text-xs text-muted-foreground">
            {formatRunningTime(row.videoSeconds) ?? "Length unknown"}
          </span>
        )}
      </>
    ),
  },
  {
    key: "purchases",
    header: "Purchases",
    className: "tabular-nums",
    cell: (row) => row.purchases,
  },
];

/**
 * Moderation's Products tab: by default the products with an open report, the
 * longest-waiting first. A row opens the product's decision page.
 */
export function ProductsTab() {
  const { basePath } = useBackofficeCapability();
  const list = useListParams({ filterKeys: PRODUCT_FILTER_KEYS });
  const view = viewParam.parse(list.filters.view ?? undefined);
  const status = statusParam.parse(list.filters.status);
  const category = categoryParam.parse(list.filters.category);

  const request = new URLSearchParams({ view, page: String(list.page) });
  if (list.q) request.set("q", list.q);
  if (status) request.set("status", status);
  if (category) request.set("category", category);
  const requestQuery = request.toString();

  const { data, isPlaceholderData, isPending, isError, refetch } = useQuery({
    queryKey: [...PRODUCTS_QUERY_KEY, requestQuery],
    queryFn: async () => {
      const response = await fetch(
        `/api/admin/digital-products?${requestQuery}`,
      );
      return readListBody(
        response,
        backofficeProductsPageSchema,
        "Failed to fetch products",
      );
    },
    placeholderData: keepPreviousData,
  });
  // Only a page's own answer may clamp it, not the previous page's placeholder.
  usePageWithinTotal(
    list.page,
    list.setPage,
    isPlaceholderData ? undefined : data?.total,
    data?.pageSize ?? 1,
  );

  const narrowed = Boolean(list.q) || status !== null || category !== null;
  const changed = narrowed || view !== DEFAULT_PRODUCT_VIEW;

  return (
    <div className="space-y-4">
      <ResponsiveTable<BackofficeProductRow>
        toolbar={
          <FilterBar
            search={{
              label: "Search products",
              placeholder: "Title, owner or product ID",
              value: list.q,
              onChange: list.setQ,
            }}
            selects={[
              {
                key: "view",
                label: "Show",
                value: view,
                options: VIEW_OPTIONS,
                onChange: (value) =>
                  list.setFilter(
                    "view",
                    value === DEFAULT_PRODUCT_VIEW ? null : value,
                  ),
              },
              {
                key: "status",
                label: "Status",
                value: status ?? ANY,
                options: STATUS_OPTIONS,
                onChange: (value) =>
                  list.setFilter("status", value === ANY ? null : value),
              },
              {
                key: "category",
                label: "Category",
                value: category ?? ANY,
                options: CATEGORY_OPTIONS,
                onChange: (value) =>
                  list.setFilter("category", value === ANY ? null : value),
              },
            ]}
            canClear={changed}
            onClear={list.clear}
          />
        }
        columns={COLUMNS}
        rows={data?.rows ?? []}
        getRowId={(row) => row.id}
        getRowHref={(row) =>
          `${basePath}/products/${encodeURIComponent(row.id)}`
        }
        isLoading={isPending && !data}
        error={isError && !data}
        onRetry={() => void refetch()}
        empty={changed ? <NoResults onClear={list.clear} /> : <AllCaughtUp />}
      />
      {/* Kept mounted on an empty page, so the list can always page back. */}
      {data && data.total > 0 && (
        <TablePagination
          page={data.page}
          pageSize={data.pageSize}
          total={data.total}
          onPageChange={list.setPage}
        />
      )}
    </div>
  );
}
