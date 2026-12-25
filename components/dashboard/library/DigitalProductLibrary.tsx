"use client";

import { useId, useRef, useState } from "react";
import Link from "next/link";
import {
  ChevronRight,
  FileDown,
  MoreVertical,
  Search,
  Star,
} from "lucide-react";

import { EmptyState, NoResults } from "@/components/dashboard/EmptyState";
import { Panel, PanelRows } from "@/components/dashboard/Panel";
import { StatusBadge } from "@/components/dashboard/StatusBadge";
import { ReportProductDialog } from "@/components/digital-products/ReportProductButton";
import { BuyerFilesWithReview } from "@/components/digital-products/reviews/BuyerFilesWithReview";
import { RateProductForm } from "@/components/digital-products/reviews/RateProductForm";
import { ProductCover } from "@/components/explore/ProductCover";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Input } from "@/components/ui/input";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  PURCHASE_SORTS,
  shownPurchases,
  type PurchaseSort,
} from "@/lib/dashboard/purchases-view";
import { DIGITAL_PRODUCT_CATEGORY_LABEL } from "@/lib/digital-products/constants";
import { REVIEW_REMOVED_TEXT } from "@/lib/digital-products/review-display";
import { countOf } from "@/lib/digital-products/seller-row";
import type {
  LapsedProductReview,
  LibraryProduct,
} from "@/lib/data/digital-product-library";
import { cn } from "@/utils/tailwind";

/** The buyer's purchased and claimed products, each with its current files, then reviews of products they no longer hold. */
export function DigitalProductLibrary({
  products,
  lapsedReviews,
}: Readonly<{
  products: LibraryProduct[];
  lapsedReviews: LapsedProductReview[];
}>) {
  return (
    <div className="space-y-6">
      <HeldProducts products={products} />
      {lapsedReviews.length > 0 && <LapsedReviews reviews={lapsedReviews} />}
    </div>
  );
}

const ALL_CATEGORIES = "all";

function HeldProducts({ products }: Readonly<{ products: LibraryProduct[] }>) {
  const [search, setSearch] = useState("");
  const [category, setCategory] = useState(ALL_CATEGORIES);
  const [sort, setSort] = useState<PurchaseSort>("new");

  if (products.length === 0) {
    return (
      <EmptyState
        variant="page"
        icon={FileDown}
        title="No digital products yet"
        description="E-books, templates, videos and other files you buy or claim from experts appear here, ready to download or watch."
        action={
          <Button asChild className="min-h-10">
            <Link href="/explore/products">Browse products</Link>
          </Button>
        }
      />
    );
  }
  const categories = [...new Set(products.map((p) => p.category))];
  const shown = shownPurchases(products, {
    search,
    category: category === ALL_CATEGORIES ? "" : category,
    sort,
  });
  return (
    <div className="space-y-4">
      <div className="flex flex-wrap gap-2">
        <div className="relative min-w-0 flex-1 basis-full sm:basis-56">
          <Search
            className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground"
            aria-hidden
          />
          <Input
            type="search"
            aria-label="Search what you bought"
            placeholder="Search what you bought"
            className="h-10 bg-card pl-9"
            value={search}
            onChange={(event) => setSearch(event.target.value)}
          />
        </div>
        <Select value={category} onValueChange={setCategory}>
          <SelectTrigger
            className="h-10 min-w-0 flex-1 bg-card sm:w-44 sm:flex-none"
            aria-label="Category"
          >
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value={ALL_CATEGORIES}>All categories</SelectItem>
            {categories.map((value) => (
              <SelectItem key={value} value={value}>
                {DIGITAL_PRODUCT_CATEGORY_LABEL[value]}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        <Select
          value={sort}
          onValueChange={(value) => setSort(value as PurchaseSort)}
        >
          <SelectTrigger
            className="h-10 min-w-0 flex-1 bg-card sm:w-44 sm:flex-none"
            aria-label="Sort by"
          >
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {PURCHASE_SORTS.map((option) => (
              <SelectItem key={option.value} value={option.value}>
                {option.label}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </div>
      <Panel>
        {shown.length === 0 ? (
          <NoResults
            title="Nothing matches"
            onClear={() => {
              setSearch("");
              setCategory(ALL_CATEGORIES);
            }}
          />
        ) : (
          <PanelRows>
            {shown.map((product) => (
              <PurchaseRow key={product.purchaseId} product={product} />
            ))}
          </PanelRows>
        )}
      </Panel>
    </div>
  );
}

const boughtOn = (date: Date) =>
  date.toLocaleDateString("en-IN", {
    dateStyle: "medium",
    timeZone: "Asia/Kolkata",
  });

/** One held product; its files and rating unfold under it and stay mounted once shown. */
function PurchaseRow({ product }: Readonly<{ product: LibraryProduct }>) {
  const [open, setOpen] = useState(false);
  const [shown, setShown] = useState(false);
  const [reporting, setReporting] = useState(false);
  const more = useRef<HTMLButtonElement>(null);
  const titleId = useId();
  const panelId = useId();
  const href = `/explore/products/${product.slug}`;
  const review = product.review?.removed ? null : product.review;
  const toggle = () => {
    setShown(true);
    setOpen((value) => !value);
  };
  let filesLabel: string | null = null;
  if (!product.takenDown && product.files.length) {
    filesLabel = countOf(product.files.length, "file");
  } else if (!product.takenDown && product.removed.length) {
    filesLabel = "Removed files";
  }
  let note: string | null = null;
  if (product.takenDown) {
    note = product.free
      ? "This product was taken down, so its files can no longer be downloaded."
      : "This product was taken down, so its files can no longer be downloaded. Contact support about a refund.";
    if (product.review?.removed) note = `${note} ${REVIEW_REMOVED_TEXT}`;
  } else if (!filesLabel) {
    note = "There are no files to download right now.";
  }
  const titleClass = "min-w-0 break-words text-sm font-medium";

  return (
    <li aria-labelledby={titleId}>
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2 px-4 py-3 sm:px-5">
        <div className="w-12 shrink-0">
          <ProductCover
            compact
            title={product.title}
            category={product.category}
            seller={product.creatorName ?? ""}
            imagePath={product.coverImagePath}
            sizes="48px"
          />
        </div>
        <div className="min-w-0 flex-1 basis-44">
          <div className="flex flex-wrap items-center gap-2">
            {/* A taken-down product's page does not load, even for its buyers. */}
            {product.takenDown ? (
              <span id={titleId} className={titleClass}>
                {product.title}
              </span>
            ) : (
              <Link
                id={titleId}
                href={href}
                className={cn(
                  titleClass,
                  "-my-2.5 rounded-sm py-2.5 underline-offset-4 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                )}
              >
                {product.title}
              </Link>
            )}
            {product.updated && !product.takenDown && (
              <StatusBadge label="Updated" tone="info" />
            )}
            {product.takenDown && (
              <StatusBadge label="Unavailable" tone="neutral" />
            )}
          </div>
          <p className="text-[13px] text-muted-foreground">
            {DIGITAL_PRODUCT_CATEGORY_LABEL[product.category]}
            {product.creatorName ? ` by ${product.creatorName}` : ""}
            {" · "}
            {product.free ? "Free, added" : "bought"}{" "}
            {boughtOn(product.purchasedAt)}
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {(review || product.canReview) && (
            <Button
              variant="ghost"
              className="min-h-10"
              aria-expanded={open}
              aria-controls={shown ? panelId : undefined}
              onClick={toggle}
            >
              {review ? (
                `You rated it ${review.rating} of 5`
              ) : (
                <>
                  <Star className="h-4 w-4" aria-hidden />
                  Rate
                </>
              )}
            </Button>
          )}
          {filesLabel && (
            <Button
              variant="outline"
              className="min-h-10"
              aria-expanded={open}
              aria-controls={shown ? panelId : undefined}
              onClick={toggle}
            >
              {filesLabel}
              <ChevronRight
                className={cn(
                  "h-4 w-4 motion-safe:transition-transform",
                  open && "rotate-90",
                )}
                aria-hidden
              />
            </Button>
          )}
          <DropdownMenu modal={false}>
            <DropdownMenuTrigger asChild>
              <Button
                ref={more}
                variant="ghost"
                className="h-10 w-10 p-0"
                aria-label={`More for ${product.title}`}
              >
                <MoreVertical className="h-4 w-4" aria-hidden />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end">
              {!product.takenDown && (
                <DropdownMenuItem asChild className="min-h-10">
                  <Link href={href}>View product page</Link>
                </DropdownMenuItem>
              )}
              <DropdownMenuItem asChild className="min-h-10">
                <Link href="/support">Contact support</Link>
              </DropdownMenuItem>
              <DropdownMenuItem
                className="min-h-10"
                onSelect={() => setReporting(true)}
              >
                Report this product
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
      </div>
      {note && (
        <p className="px-4 pb-3 text-sm text-muted-foreground sm:px-5">
          {note}
        </p>
      )}
      {shown && (
        <div
          id={panelId}
          hidden={!open}
          className="space-y-3 border-t border-border bg-muted/30 px-4 py-3 sm:px-5 [&_li_a]:min-h-10 [&_li_a]:min-w-10 [&_li_button]:min-h-10 [&_li_button]:min-w-10"
        >
          <BuyerFilesWithReview
            productId={product.productId}
            files={
              product.takenDown
                ? null
                : {
                    files: product.files,
                    removed: product.removed,
                    sections: product.sections,
                    free: product.free,
                    refundable: product.refundable,
                  }
            }
            review={{
              review: product.review,
              canReview: product.canReview,
            }}
          />
        </div>
      )}
      <ReportProductDialog
        productId={product.productId}
        open={reporting}
        onOpenChange={(next) => {
          setReporting(next);
          if (!next) setTimeout(() => more.current?.focus());
        }}
      />
    </li>
  );
}

/** The buyer's own reviews of products they no longer hold; the product page may not open for them. */
function LapsedReviews({
  reviews,
}: Readonly<{ reviews: LapsedProductReview[] }>) {
  return (
    <section className="space-y-3" aria-labelledby="lapsed-reviews">
      <div className="space-y-1">
        <h2 id="lapsed-reviews" className="text-sm font-semibold">
          Reviews of products you no longer have
        </h2>
        <p className="text-xs text-muted-foreground">
          After a refund your review stays on the product. You can still change
          or delete it here.
        </p>
      </div>
      <ul className="space-y-3">
        {reviews.map((lapsed) => (
          <li key={lapsed.productId}>
            <Card>
              <CardContent className="space-y-3 p-4">
                <p className="font-medium">{lapsed.title}</p>
                <RateProductForm
                  productId={lapsed.productId}
                  review={lapsed.review}
                  canReview={lapsed.canReview}
                />
              </CardContent>
            </Card>
          </li>
        ))}
      </ul>
    </section>
  );
}
