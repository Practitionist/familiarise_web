import type { Metadata } from "next";
import Link from "next/link";

import { ListFilterForm } from "@/components/dashboard/backoffice/ListFilterForm";
import { ListPager } from "@/components/dashboard/backoffice/ListPager";
import { OrganizationOwner } from "@/components/dashboard/backoffice/OrganizationOwner";
import { PersonCell } from "@/components/dashboard/backoffice/PersonCell";
import {
  PRODUCT_STATUS,
  TAKEN_DOWN,
} from "@/components/dashboard/backoffice/products/product-labels";
import {
  DashboardContent,
  PageHeader,
} from "@/components/dashboard/PageScaffold";
import { StatusBadge } from "@/components/dashboard/StatusBadge";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { requireBackofficePage } from "@/lib/auth-guard";
import { pageNumberSchema } from "@/lib/backoffice/list-paging";
import {
  PRODUCTS_PAGE_SIZE,
  productFiltersSchema,
  readProducts,
} from "@/lib/backoffice/products-read";
import {
  DIGITAL_PRODUCT_CATEGORY_LABEL,
  formatRunningTime,
} from "@/lib/digital-products/constants";
import { formatFileSize } from "@/lib/documents/document-utils";
import { formatCurrencyAmount } from "@/utils/formatting";

export const metadata: Metadata = { title: "Products — Familiarise" };

const STATUS_OPTIONS = Object.entries(PRODUCT_STATUS).map(([value, s]) => ({
  value,
  label: s.label,
}));
const CATEGORY_OPTIONS = Object.entries(DIGITAL_PRODUCT_CATEGORY_LABEL).map(
  ([value, label]) => ({ value, label }),
);

/** Every digital product with its files, sales and open reports; a row opens its detail. */
export default async function BackofficeProductsPage({
  params,
  searchParams,
}: Readonly<{
  params: Promise<{ tree: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}>) {
  const { cap } = await requireBackofficePage(
    "moderation.manage",
    (await params).tree,
  );
  const sp = await searchParams;
  const filters = productFiltersSchema.parse(sp);
  const page = pageNumberSchema.parse(
    Array.isArray(sp.page) ? sp.page[0] : sp.page,
  );
  const { rows, total } = await readProducts({ filters, page });
  const here = `${cap.basePath}/products`;
  const query = {
    status: filters.status,
    category: filters.category,
    reported: filters.reported ? "1" : undefined,
    takenDown: filters.takenDown ? "1" : undefined,
    reviewReported: filters.reviewReported ? "1" : undefined,
  };

  return (
    <>
      <PageHeader
        title="Products"
        description="Every digital product, the most recently changed first. Open one to read its files and reports, or to take it down."
      />
      <DashboardContent>
        <ListFilterForm
          action={here}
          selects={[
            {
              name: "status",
              label: "Status",
              value: filters.status,
              options: STATUS_OPTIONS,
            },
            {
              name: "category",
              label: "Category",
              value: filters.category,
              options: CATEGORY_OPTIONS,
            },
          ]}
          flags={[
            {
              name: "reported",
              label: "Open reports",
              checked: filters.reported,
            },
            {
              name: "takenDown",
              label: "Taken down",
              checked: filters.takenDown,
            },
            {
              name: "reviewReported",
              label: "Reported reviews",
              checked: filters.reviewReported,
            },
          ]}
        />
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>Product</TableHead>
              <TableHead>Owner</TableHead>
              <TableHead>Category</TableHead>
              <TableHead>Price</TableHead>
              <TableHead>Status</TableHead>
              <TableHead>Files</TableHead>
              <TableHead>Purchases</TableHead>
              <TableHead>Open reports</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {rows.length === 0 ? (
              <TableRow>
                <TableCell colSpan={8} className="text-muted-foreground">
                  No products match.
                </TableCell>
              </TableRow>
            ) : null}
            {rows.map((row) => (
              <TableRow key={row.id}>
                <TableCell>
                  <Link
                    href={`${here}/${encodeURIComponent(row.id)}`}
                    className="font-medium underline-offset-4 [overflow-wrap:anywhere] hover:underline"
                  >
                    {row.title}
                  </Link>
                  {row.organizationName ? (
                    <div className="text-xs text-muted-foreground">
                      {row.organizationName}
                    </div>
                  ) : null}
                </TableCell>
                <TableCell>
                  {row.owner ? (
                    <PersonCell person={row.owner} />
                  ) : (
                    <OrganizationOwner name={row.organizationName} />
                  )}
                </TableCell>
                <TableCell>
                  {DIGITAL_PRODUCT_CATEGORY_LABEL[row.category]}
                </TableCell>
                <TableCell>
                  {row.pricePaise === 0
                    ? "Free"
                    : formatCurrencyAmount(row.pricePaise, "INR")}
                </TableCell>
                <TableCell>
                  <StatusBadge
                    {...(row.takenDownAt
                      ? TAKEN_DOWN
                      : PRODUCT_STATUS[row.status])}
                  />
                </TableCell>
                <TableCell>
                  {row.fileCount} · {formatFileSize(row.totalBytes)}
                  {row.videoSeconds !== null ? (
                    <div className="text-xs text-muted-foreground">
                      {formatRunningTime(row.videoSeconds) ?? "Length unknown"}
                    </div>
                  ) : null}
                </TableCell>
                <TableCell>{row.purchases}</TableCell>
                <TableCell>{row.openReports}</TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
        <ListPager
          base={here}
          query={query}
          page={page}
          total={total}
          pageSize={PRODUCTS_PAGE_SIZE}
        />
      </DashboardContent>
    </>
  );
}
