"use client";

import { useMemo } from "react";
import Link from "next/link";
import { useQuery } from "@tanstack/react-query";
import { FileDown, Loader2, Plus } from "lucide-react";
import * as z from "zod";
import { DigitalProductCategory } from "@prisma/client";

import { EmptyState } from "@/components/dashboard/DataCard";
import { StatusBadge } from "@/components/dashboard/StatusBadge";
import { Button } from "@/components/ui/button";
import {
  ResponsiveTable,
  type ResponsiveColumn,
} from "@/components/ui/responsive-table";
import { orgDigitalProductsQueryKey } from "@/components/offerings/list/DigitalProductList";
import { DIGITAL_PRODUCT_CATEGORY_LABEL } from "@/lib/digital-products/constants";
import { formatCurrencyAmount } from "@/utils/formatting";

const productRowSchema = z.object({
  id: z.string(),
  title: z.string(),
  category: z.nativeEnum(DigitalProductCategory),
  pricePaise: z.number(),
  status: z.enum(["DRAFT", "PUBLISHED", "ARCHIVED"]),
  takenDownAt: z.string().nullable(),
  _count: z.object({ assets: z.number(), purchases: z.number() }),
});
const productListSchema = z.object({ data: z.array(productRowSchema) });
type ProductRow = z.infer<typeof productRowSchema>;

export function orgProductHref(orgId: string, productId: string) {
  return `/dashboard/organization/${orgId}/catalog/products/${encodeURIComponent(productId)}`;
}

function ProductStatus({ row }: Readonly<{ row: ProductRow }>) {
  if (row.takenDownAt) {
    return <StatusBadge label="Taken down" tone="critical" size="sm" />;
  }
  if (row.status === "PUBLISHED") {
    return <StatusBadge label="On sale" tone="success" size="sm" />;
  }
  return row.status === "ARCHIVED" ? (
    <StatusBadge label="Archived" tone="neutral" size="sm" />
  ) : (
    <StatusBadge label="Draft" tone="caution" size="sm" />
  );
}

/** Catalog › Products: the digital products the organisation owns and sells. */
export function ProductsPanel({ orgId }: Readonly<{ orgId: string }>) {
  const { data, isLoading, error } = useQuery({
    queryKey: orgDigitalProductsQueryKey(orgId),
    queryFn: async () => {
      const res = await fetch(
        `/api/organizations/${encodeURIComponent(orgId)}/digital-products`,
      );
      const body: unknown = await res.json().catch(() => null);
      if (!res.ok) throw new Error("Failed to load the products");
      return productListSchema.parse(body).data;
    },
  });

  const columns = useMemo<ResponsiveColumn<ProductRow>[]>(
    () => [
      {
        key: "title",
        header: "Product",
        primary: true,
        cell: (r) => (
          <div className="flex flex-wrap items-center gap-2">
            <Link
              href={orgProductHref(orgId, r.id)}
              className="font-medium underline-offset-4 hover:underline"
            >
              {r.title}
            </Link>
            <ProductStatus row={r} />
          </div>
        ),
      },
      {
        key: "category",
        header: "Category",
        cell: (r) => DIGITAL_PRODUCT_CATEGORY_LABEL[r.category],
      },
      {
        key: "price",
        header: "Price",
        cell: (r) =>
          r.pricePaise === 0
            ? "Free"
            : formatCurrencyAmount(r.pricePaise, "INR"),
      },
      {
        key: "files",
        header: "Files",
        className: "tabular-nums",
        cell: (r) => r._count.assets,
      },
      {
        key: "buyers",
        header: "Buyers",
        className: "tabular-nums",
        cell: (r) => r._count.purchases,
      },
    ],
    [orgId],
  );

  const newProduct = (
    <Button asChild size="sm">
      <Link href={`/dashboard/organization/${orgId}/catalog/products/new`}>
        <Plus className="mr-1.5 h-4 w-4" />
        New product
      </Link>
    </Button>
  );

  if (isLoading) {
    return (
      <div className="flex items-center justify-center py-12 text-muted-foreground">
        <Loader2 className="mr-2 h-5 w-5 animate-spin" />
        Loading the products…
      </div>
    );
  }

  if (error) {
    return (
      <EmptyState
        icon={FileDown}
        title="Couldn't load the products"
        description={error instanceof Error ? error.message : undefined}
      />
    );
  }

  if (!data || data.length === 0) {
    return (
      <EmptyState
        icon={FileDown}
        title="No products yet"
        description="Files and videos you sell here are owned by the organization, and their earnings are paid to it."
        action={newProduct}
      />
    );
  }

  return (
    <div className="space-y-3">
      <div className="flex justify-end">{newProduct}</div>
      <ResponsiveTable columns={columns} rows={data} getRowId={(r) => r.id} />
    </div>
  );
}
