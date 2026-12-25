import Link from "next/link";
import { AlertTriangle, ChevronLeft, FileText, PlayCircle } from "lucide-react";

import { EmptyState } from "@/components/dashboard/EmptyState";
import {
  Panel,
  PanelLink,
  PanelRow,
  PanelRows,
} from "@/components/dashboard/Panel";
import { StatusBadge } from "@/components/dashboard/StatusBadge";
import { ProductDescription } from "@/components/digital-products/ProductDescription";
import { ProductCover } from "@/components/explore/ProductCover";
import { FILE_STATUS_CHIP } from "@/components/offerings/editor/ProductFilesManager";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import type { OwnerProduct } from "@/lib/data/expert-products";
import {
  DIGITAL_PRODUCT_CATEGORY_LABEL,
  digitalProductCaps,
  formatRunningTime,
  isDigitalProductVideo,
} from "@/lib/digital-products/constants";
import { describeRejectReason } from "@/lib/digital-products/reject-reasons";
import {
  countOf,
  sellerPrice,
  sellerProductStatus,
} from "@/lib/digital-products/seller-row";
import { formatFileSize } from "@/lib/documents/document-utils";
import { fileTypeLabel } from "@/lib/documents/file-policy";
import { MIN_DISTINCT_REVIEWERS } from "@/lib/reviews-display";
import { formatCurrencyAmount } from "@/utils/formatting";
import { ProductActions } from "./ProductActions";

function Figure({
  label,
  value,
  hint,
}: Readonly<{ label: string; value: string; hint: string }>) {
  return (
    <div className="min-w-0 bg-card p-4">
      <dt className="text-[13px] text-muted-foreground">{label}</dt>
      <dd className="mt-1 break-words text-xl font-semibold tabular-nums sm:text-2xl">
        {value}
      </dd>
      <dd className="mt-1 text-xs text-muted-foreground">{hint}</dd>
    </div>
  );
}

function Numbers({ product }: Readonly<{ product: OwnerProduct }>) {
  const { numbers, reviews } = product;
  const rating = reviews.rating
    ? `${reviews.rating.average.toFixed(1)} from ${reviews.reviewCount}`
    : reviews.reviewCount
      ? countOf(reviews.reviewCount, "review")
      : "None yet";
  return (
    <dl className="grid grid-cols-2 gap-px overflow-hidden rounded-xl border border-border bg-border shadow-elevation-1 lg:grid-cols-4">
      <Figure
        label="Buyers"
        value={numbers.buyers.toLocaleString("en-IN")}
        hint="Hold it now, free claims included"
      />
      <Figure
        label="Sales"
        value={formatCurrencyAmount(numbers.salesPaise, "INR")}
        hint="What buyers paid, before fees. Refunds are taken off."
      />
      <Figure
        label="Downloads"
        value={numbers.downloads.toLocaleString("en-IN")}
        hint="File downloads by buyers. Video plays are not counted."
      />
      <Figure
        label="Rating"
        value={rating}
        hint={
          reviews.rating
            ? "Average of buyers' stars"
            : `An average shows from ${MIN_DISTINCT_REVIEWERS} reviews`
        }
      />
    </dl>
  );
}

function Files({
  product,
  editHref,
}: Readonly<{ product: OwnerProduct; editHref: string }>) {
  return (
    <Panel
      title="Files"
      count={`${product.liveFileCount} of ${digitalProductCaps(product.category).files}`}
      action={<PanelLink href={editHref}>Manage files</PanelLink>}
    >
      {product.files.length === 0 ? (
        <EmptyState
          title="No files yet"
          description="Add one before you publish."
        />
      ) : (
        <PanelRows>
          {product.files.map((file) => {
            const Icon = isDigitalProductVideo(file.mimeType)
              ? PlayCircle
              : FileText;
            const facts = [
              file.section?.title,
              fileTypeLabel(file),
              formatFileSize(file.sizeBytes),
              formatRunningTime(file.durationSeconds),
            ].filter(Boolean);
            return (
              <PanelRow
                key={file.id}
                leading={
                  <Icon className="h-4 w-4 text-muted-foreground" aria-hidden />
                }
                title={file.name}
                detail={
                  <>
                    {facts.join(" · ")}
                    {file.status === "REJECTED" && (
                      <span className="block text-foreground">
                        {describeRejectReason(file.rejectReason).message}
                      </span>
                    )}
                  </>
                }
                status={
                  <StatusBadge {...FILE_STATUS_CHIP[file.status]} withDot />
                }
              />
            );
          })}
        </PanelRows>
      )}
      {product.liveFileCount > 0 && (
        <p className="border-t border-border px-4 py-2.5 text-[13px] text-muted-foreground sm:px-5">
          When you replace a file, people who already bought it get the new one.
        </p>
      )}
    </Panel>
  );
}

const reviewDay = (date: Date) =>
  date.toLocaleDateString("en-IN", {
    dateStyle: "medium",
    timeZone: "Asia/Kolkata",
  });

function Reviews({ product }: Readonly<{ product: OwnerProduct }>) {
  const { reviews, nextCursor, reviewCount } = product.reviews;
  // A draft or taken-down product has no public page to reply on.
  const page =
    product.status !== "DRAFT" && !product.takenDownAt
      ? `/explore/products/${product.slug}`
      : null;
  return (
    <Panel
      title="Reviews"
      count={reviewCount || null}
      action={
        page && nextCursor ? (
          <PanelLink href={`${page}#reviews`}>All reviews</PanelLink>
        ) : undefined
      }
    >
      {reviews.length === 0 ? (
        <EmptyState
          title="No reviews yet"
          description="Buyers can rate it once they have opened it."
        />
      ) : (
        <PanelRows>
          {reviews.map((review) => (
            <PanelRow
              key={review.id}
              title={
                <>
                  {review.authorName}{" "}
                  <span className="font-normal text-muted-foreground">
                    · {review.rating} of 5 · {reviewDay(review.createdAt)}
                  </span>
                </>
              }
              detail={
                <>
                  {review.body && (
                    <p className="whitespace-pre-line break-words text-foreground">
                      {review.body}
                    </p>
                  )}
                  {review.reply && (
                    <p className="whitespace-pre-line break-words">
                      You replied: {review.reply.body}
                    </p>
                  )}
                  {review.seller.replyRemoved && (
                    <p>Our team removed your reply.</p>
                  )}
                </>
              }
              actions={
                page && !review.reply && !review.seller.replyRemoved ? (
                  <Button asChild variant="outline" className="min-h-10">
                    <Link
                      href={`${page}?review=${review.id}#review-${review.id}`}
                      aria-label={`Reply to ${review.authorName}`}
                    >
                      Reply
                    </Link>
                  </Button>
                ) : undefined
              }
            />
          ))}
        </PanelRows>
      )}
    </Panel>
  );
}

/** The expert's own page for one product. */
export function ProductOverview({
  expertId,
  product,
}: Readonly<{ expertId: string; product: OwnerProduct }>) {
  const listHref = `/dashboard/expert/${expertId}/products`;
  const editHref = `/dashboard/expert/${expertId}/offerings/digital-product/${product.id}/edit`;
  return (
    <div className="space-y-6">
      <div>
        <Link
          href={listHref}
          className="mb-3 inline-flex min-h-10 items-center gap-1 rounded-sm text-sm text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          <ChevronLeft className="h-4 w-4" aria-hidden />
          All products
        </Link>
        <header className="flex flex-col gap-5 sm:flex-row">
          <div className="w-32 shrink-0 sm:w-44">
            <ProductCover
              title={product.title}
              category={product.category}
              seller=""
              imagePath={product.coverImagePath}
              sizes="176px"
            />
          </div>
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-2">
              <StatusBadge {...sellerProductStatus(product)} withDot />
              <span className="rounded-full border border-border bg-muted px-2 py-0.5 text-[11px] font-medium text-muted-foreground">
                {DIGITAL_PRODUCT_CATEGORY_LABEL[product.category]}
              </span>
            </div>
            <h1 className="mt-2 break-words text-xl font-semibold tracking-tight sm:text-[22px]">
              {product.title}
            </h1>
            {product.subtitle && (
              <p className="mt-1 max-w-2xl text-sm text-muted-foreground">
                {product.subtitle}
              </p>
            )}
            <p className="my-3 text-2xl font-semibold tabular-nums">
              {sellerPrice(product.pricePaise)}
            </p>
            <ProductActions
              expertId={expertId}
              product={{
                id: product.id,
                slug: product.slug,
                title: product.title,
              }}
              live={product.status === "PUBLISHED" && !product.takenDownAt}
            />
          </div>
        </header>
      </div>
      {product.takenDownAt && (
        <Alert
          variant="destructive"
          className="text-foreground [&>svg]:text-destructive"
        >
          <AlertTriangle className="h-4 w-4" aria-hidden />
          <AlertTitle>This product was taken down</AlertTitle>
          <AlertDescription>
            {product.takedownReason ??
              "It breaks our content rules. Contact support if you think this is a mistake."}
          </AlertDescription>
        </Alert>
      )}
      <Numbers product={product} />
      <Files product={product} editHref={editHref} />
      <Reviews product={product} />
      <Panel title="Description" padded>
        <div className="[&>div]:max-w-3xl [&>div]:text-sm">
          <ProductDescription markdown={product.description} />
        </div>
      </Panel>
    </div>
  );
}
