"use client";

import { useState } from "react";
import Link from "next/link";
import { useQuery } from "@tanstack/react-query";
import { FileText, Search } from "lucide-react";
import { z } from "zod";
import { DigitalProductCategory, DigitalProductStatus } from "@prisma/client";

import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { EmptyState, NoResults } from "@/components/dashboard/EmptyState";
import { ErrorState } from "@/components/dashboard/ErrorState";
import { Panel, PanelRow, PanelRows } from "@/components/dashboard/Panel";
import { PanelRowsSkeleton } from "@/components/dashboard/PanelRowsSkeleton";
import { StatusBadge } from "@/components/dashboard/StatusBadge";
import { TablePagination } from "@/components/dashboard/TablePagination";
import { DIGITAL_PRODUCT_CATEGORY_LABEL } from "@/lib/digital-products/constants";
import {
  SELLER_PRODUCT_STATES,
  countOf,
  sellerPrice,
  sellerProductStatus,
} from "@/lib/digital-products/seller-row";
import { useProductShare } from "./useProductShare";

export const MY_DIGITAL_PRODUCTS_QUERY_KEY = ["digital-products", "mine"];

/** An organisation's own products, as Catalog › Products lists them. */
export function orgDigitalProductsQueryKey(orgId: string) {
  return ["digital-products", "organization", orgId];
}

const rowSchema = z.object({
  id: z.string(),
  title: z.string(),
  slug: z.string(),
  category: z.nativeEnum(DigitalProductCategory),
  pricePaise: z.number(),
  status: z.nativeEnum(DigitalProductStatus),
  takenDownAt: z.string().nullable(),
  _count: z.object({ assets: z.number(), purchases: z.number() }),
});

const PAGE_SIZE = 10;
const ANY_STATUS = "any";

/** The signed-in expert's own digital products, newest first. */
export function DigitalProductList({
  expertId,
}: Readonly<{ expertId: string }>) {
  const share = useProductShare(expertId);
  const [search, setSearch] = useState("");
  const [status, setStatus] = useState(ANY_STATUS);
  const [page, setPage] = useState(1);
  const { data, isPending, isError, refetch } = useQuery({
    queryKey: MY_DIGITAL_PRODUCTS_QUERY_KEY,
    queryFn: async () => {
      const res = await fetch("/api/digital-products");
      if (!res.ok) throw new Error(`Failed to load products (${res.status})`);
      return z.object({ data: z.array(rowSchema) }).parse(await res.json())
        .data;
    },
  });

  if (isPending) return <PanelRowsSkeleton titled={false} rows={4} />;
  if (isError) {
    return (
      <ErrorState
        title="Couldn't load your digital products"
        description="Try again in a moment."
        onRetry={() => void refetch()}
      />
    );
  }
  if (data.length === 0) {
    return (
      <Panel padded>
        <EmptyState
          icon={FileText}
          title="Sell a file people can download"
          description="E-books, templates, ZIP bundles, printables and audio. Buyers pay once and keep access for life."
          action={
            <Button asChild className="min-h-10">
              <Link
                href={`/dashboard/expert/${expertId}/offerings/digital-product/new`}
              >
                New product
              </Link>
            </Button>
          }
        />
      </Panel>
    );
  }

  const needle = search.trim().toLowerCase();
  const matching = data.filter(
    (row) =>
      row.title.toLowerCase().includes(needle) &&
      (status === ANY_STATUS || sellerProductStatus(row).label === status),
  );
  // A refetch or a filter can leave the page past the end.
  const shownPage = Math.min(
    page,
    Math.max(1, Math.ceil(matching.length / PAGE_SIZE)),
  );
  const rows = matching.slice(
    (shownPage - 1) * PAGE_SIZE,
    shownPage * PAGE_SIZE,
  );
  const clear = () => {
    setSearch("");
    setStatus(ANY_STATUS);
    setPage(1);
  };

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap gap-2">
        <div className="relative min-w-0 flex-1 basis-56">
          <Search
            className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground"
            aria-hidden
          />
          <Input
            type="search"
            aria-label="Search products"
            placeholder="Search products"
            className="h-10 bg-card pl-9"
            value={search}
            onChange={(event) => {
              setSearch(event.target.value);
              setPage(1);
            }}
          />
        </div>
        <Select
          value={status}
          onValueChange={(value) => {
            setStatus(value);
            setPage(1);
          }}
        >
          <SelectTrigger className="h-10 w-40 bg-card" aria-label="Status">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value={ANY_STATUS}>Any status</SelectItem>
            {SELLER_PRODUCT_STATES.map((state) => (
              <SelectItem key={state} value={state}>
                {state}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </div>
      <Panel>
        {rows.length === 0 ? (
          <NoResults title="Nothing matches" onClear={clear} />
        ) : (
          <PanelRows>
            {rows.map((row) => {
              const chip = sellerProductStatus(row);
              const live = row.status === "PUBLISHED" && !row.takenDownAt;
              return (
                <PanelRow
                  key={row.id}
                  title={row.title}
                  href={`/dashboard/expert/${expertId}/products/${row.id}`}
                  detail={
                    <>
                      {DIGITAL_PRODUCT_CATEGORY_LABEL[row.category]} ·{" "}
                      {sellerPrice(row.pricePaise)} ·{" "}
                      {countOf(row._count.assets, "file")} ·{" "}
                      {countOf(row._count.purchases, "buyer")}
                      {share.manualField(row)}
                    </>
                  }
                  status={<StatusBadge {...chip} withDot />}
                  actions={
                    <>
                      {live && (
                        <>
                          <Button asChild variant="ghost" className="min-h-10">
                            <Link
                              href={`/explore/products/${row.slug}`}
                              target="_blank"
                              rel="noopener noreferrer"
                              aria-label={`View page of ${row.title}`}
                            >
                              View page
                            </Link>
                          </Button>
                          {share.control(row)}
                        </>
                      )}
                      <Button asChild variant="outline" className="min-h-10">
                        <Link
                          href={`/dashboard/expert/${expertId}/offerings/digital-product/${row.id}/edit`}
                          aria-label={`Edit ${row.title}`}
                        >
                          Edit
                        </Link>
                      </Button>
                    </>
                  }
                />
              );
            })}
          </PanelRows>
        )}
      </Panel>
      {matching.length > PAGE_SIZE && (
        <TablePagination
          page={shownPage}
          pageSize={PAGE_SIZE}
          total={matching.length}
          onPageChange={setPage}
        />
      )}
    </div>
  );
}
