import Image from "next/image";
import Link from "next/link";
import { notFound } from "next/navigation";
import type { Metadata } from "next";
import { ArrowLeft, FileText, PlayCircle } from "lucide-react";

import prisma from "@/lib/prisma";
import { getOptionalSession } from "@/lib/auth-server";
import { formatFileSize } from "@/lib/documents/document-utils";
import {
  getDigitalProductForViewer,
  getPublicDigitalProductBySlug,
  type PublicProductFile,
} from "@/lib/data/digital-products-public";
import {
  isOrgCatalogManager,
  sellerLabel,
} from "@/lib/digital-products/seller";
import { quoteDigitalProductForBuyer } from "@/lib/payments/pricing/digital-product-price";
import {
  findDigitalProductEntitlement,
  findDigitalProductRefund,
} from "@/lib/payments/digital-product-entitlement";
import {
  DIGITAL_PRODUCT_CATEGORY_LABEL,
  digitalProductLibraryHref,
  formatRunningTime,
  isDigitalProductVideo,
} from "@/lib/digital-products/constants";
import { readBuyerFiles } from "@/lib/digital-products/buyer-files";
import { descriptionPlainText } from "@/lib/digital-products/description";
import {
  contentsLine,
  groupFilesBySection,
} from "@/lib/digital-products/sections";
import { FileSectionHeading } from "@/components/digital-products/FileSectionHeading";
import {
  countSellerProductSales,
  readProductReview,
  readProductReviews,
} from "@/lib/data/digital-product-reviews";
import { readOwnReviewState } from "@/lib/digital-products/reviews";
import {
  pinnedReviewParamSchema,
  sellerSalesText,
  withPinnedReview,
} from "@/lib/digital-products/review-display";
import { ProductReviews } from "@/components/digital-products/reviews/ProductReviews";
import {
  ProductPurchasePanel,
  type ProductViewer,
} from "./ProductPurchasePanel";
import {
  PublicBreadcrumb,
  publicBreadcrumbItems,
} from "@/components/explore/PublicBreadcrumb";
import { ReportProductButton } from "@/components/digital-products/ReportProductButton";
import { ProductDescription } from "@/components/digital-products/ProductDescription";

// Ownership is per viewer, so the page renders per request.
export const dynamic = "force-dynamic";

type Params = Promise<{ slug: string }>;
type SearchParams = Promise<Record<string, string | string[] | undefined>>;

/** Set by the download route when it sends a browser back instead of a file. */
const DOWNLOAD_NOTICES: Record<string, string> = {
  "file-removed":
    "The expert removed that file, so its link no longer works. Your current files are below.",
  "file-missing":
    "That download link is out of date. Your current files are below.",
  "video-stream-only":
    "The expert lets buyers watch these videos here but not download them. Press Play below.",
  "not-entitled":
    "That file is for buyers of this product, and it isn't in your library now, for example after a refund.",
  "too-many-downloads":
    "Too many downloads in a few minutes. Wait a little, then try again.",
};

const contentsEntry = (file: PublicProductFile) => ({
  video: isDigitalProductVideo(file.mimeType),
  durationSeconds: file.durationSeconds,
});

/** One row of "What you get". */
function ProductFileItem({ file }: Readonly<{ file: PublicProductFile }>) {
  return (
    <li className="flex items-center gap-3 p-3">
      {isDigitalProductVideo(file.mimeType) ? (
        <PlayCircle
          className="h-4 w-4 shrink-0 text-muted-foreground"
          aria-hidden
        />
      ) : (
        <FileText
          className="h-4 w-4 shrink-0 text-muted-foreground"
          aria-hidden
        />
      )}
      <span className="min-w-0 flex-1 break-words" title={file.originalName}>
        {file.originalName}
      </span>
      <span className="shrink-0 text-xs text-muted-foreground">
        {formatRunningTime(file.durationSeconds) ??
          formatFileSize(file.sizeBytes)}
      </span>
    </li>
  );
}

export async function generateMetadata({
  params,
}: Readonly<{ params: Params }>): Promise<Metadata> {
  const { slug } = await params;
  const session = await getOptionalSession();
  const product = await getDigitalProductForViewer(
    slug,
    session?.user?.id ?? null,
  ).catch(() => null);
  if (!product) {
    return { title: "Product not found", robots: { index: false } };
  }
  const creator = product.creator.name;
  return {
    title: `${product.title}${creator ? ` by ${creator}` : ""} — Familiarise`,
    description:
      product.subtitle ??
      descriptionPlainText(product.description).slice(0, 155),
  };
}

export default async function DigitalProductPage({
  params,
  searchParams,
}: Readonly<{ params: Params; searchParams?: SearchParams }>) {
  const { slug } = await params;
  const query = await searchParams;
  const noticeKey = query?.notice;
  // A new-review bell names its review; a malformed id is ignored.
  const linkedReview = pinnedReviewParamSchema.safeParse(query?.review);
  const notice =
    typeof noticeKey === "string"
      ? (DOWNLOAD_NOTICES[noticeKey] ?? null)
      : null;
  const session = await getOptionalSession();
  const user = session?.user;
  // A product off sale still opens for its buyers: not discoverable, no checkout.
  const product = await getDigitalProductForViewer(slug, user?.id ?? null);
  if (!product) notFound();

  let viewer: ProductViewer = { kind: "signed-out" };
  if (user?.id) {
    const { organizationId } = product.creator;
    const manages =
      product.creator.kind === "organization" && organizationId
        ? await isOrgCatalogManager(prisma, user.id, organizationId)
        : user.consultantProfileId === product.creator.consultantProfileId;
    if (manages) {
      // Its own seller also opens it off sale (archived, or its organisation not selling).
      const onSale = (await getPublicDigitalProductBySlug(slug)) !== null;
      viewer = { kind: "owner", onSale };
    } else {
      const entitlement = await findDigitalProductEntitlement(
        prisma,
        product.id,
        user.id,
      );
      if (entitlement) {
        const views = await readBuyerFiles([
          {
            id: entitlement.id,
            productId: product.id,
            createdAt: entitlement.createdAt,
          },
        ]);
        viewer = {
          kind: "owned",
          libraryHref: digitalProductLibraryHref(user),
          free: entitlement.amountPaise === 0,
          refundable:
            entitlement.amountPaise > 0 &&
            entitlement.firstDownloadedAt === null,
          ...(views.get(entitlement.id) ?? {
            files: [],
            removed: [],
            sections: [],
          }),
        };
      }
    }
    // Signed in, neither the owner nor holding it: a buyer.
    if (viewer.kind === "signed-out") {
      const refund = await findDigitalProductRefund(
        prisma,
        product.id,
        user.id,
      );
      viewer = {
        kind: "buyer",
        name: user.name ?? undefined,
        email: user.email ?? undefined,
        refundedAt: refund?.refundedAt.toISOString() ?? null,
      };
    }
  }

  // Issued together: the rating, the newest reviews, a linked review, the seller's sales and a holder's own review.
  const [firstReviews, linked, sellerSales, ownReview] = await Promise.all([
    readProductReviews(product.id),
    linkedReview.success
      ? readProductReview(product.id, linkedReview.data)
      : null,
    countSellerProductSales(product.creator),
    viewer.kind === "owned" && user?.id
      ? readOwnReviewState(prisma, product.id, user.id)
      : null,
  ]);
  const reviews = withPinnedReview(firstReviews, linked);

  const quote =
    viewer.kind === "owned" || product.pricePaise === 0
      ? null
      : await quoteDigitalProductForBuyer({
          pricePaise: product.pricePaise,
          buyerId: viewer.kind === "buyer" && user?.id ? user.id : null,
        });
  // A prospective buyer sees the recorded earlier price, quoted as the current one is.
  const earlierQuote =
    quote && viewer.kind !== "owner" && product.struckPricePaise !== null
      ? await quoteDigitalProductForBuyer({
          pricePaise: product.struckPricePaise,
          buyerId: viewer.kind === "buyer" && user?.id ? user.id : null,
        })
      : null;

  const seller = product.creator;
  const sellerName = sellerLabel(seller);
  const breadcrumb =
    seller.kind === "expert" && seller.consultantProfileId
      ? publicBreadcrumbItems(
          { id: seller.consultantProfileId, name: seller.name },
          product.title,
        )
      : [
          { label: "Products", href: "/explore/products" },
          { label: sellerName, ...(seller.href ? { href: seller.href } : {}) },
          { label: product.title },
        ];
  const libraryHref = viewer.kind === "owned" ? viewer.libraryHref : null;

  // DOM order is the mobile order: header, purchase panel, then the long description.
  return (
    <div className="container mx-auto grid max-w-5xl gap-x-8 gap-y-6 px-4 py-6 sm:py-10 lg:grid-cols-[1.6fr_1fr]">
      <div className="flex min-w-0 items-center justify-between gap-3 text-sm text-muted-foreground lg:col-span-2">
        <PublicBreadcrumb items={breadcrumb} />
        {libraryHref && (
          <Link
            href={libraryHref}
            className="inline-flex shrink-0 items-center gap-1 font-medium text-foreground underline-offset-4 hover:underline"
          >
            <ArrowLeft className="h-3.5 w-3.5" aria-hidden />
            Back to library
          </Link>
        )}
      </div>

      <div className="min-w-0 space-y-6 lg:col-start-1">
        <div className="relative flex aspect-video items-center justify-center overflow-hidden rounded-xl bg-muted">
          {product.coverImagePath ? (
            <Image
              src={product.coverImagePath}
              alt={product.title}
              fill
              sizes="(min-width: 1024px) 600px, 100vw"
              className="object-cover"
            />
          ) : (
            <FileText
              className="h-16 w-16 text-muted-foreground/40"
              aria-hidden
            />
          )}
        </div>

        <div className="space-y-3">
          <span className="text-xs uppercase tracking-wide text-muted-foreground">
            {DIGITAL_PRODUCT_CATEGORY_LABEL[product.category]} ·{" "}
            {contentsLine(product.files.map(contentsEntry))}
          </span>
          <h1 className="break-words text-2xl font-bold tracking-tight">
            {product.title}
          </h1>
          {product.subtitle && (
            <p className="text-muted-foreground">{product.subtitle}</p>
          )}
          <p className="text-sm text-muted-foreground">
            By{" "}
            {seller.href ? (
              <Link
                href={seller.href}
                className="font-medium text-foreground underline-offset-4 hover:underline"
              >
                {sellerName}
              </Link>
            ) : (
              <span className="font-medium text-foreground">{sellerName}</span>
            )}
            {seller.headline ? ` · ${seller.headline}` : ""}
            {sellerSalesText(sellerSales)}
          </p>
        </div>
      </div>

      <aside className="h-fit min-w-0 space-y-4 rounded-xl border bg-card p-4 sm:p-6 lg:sticky lg:top-24 lg:col-start-2 lg:row-span-2 lg:row-start-2">
        {notice && (
          <p
            role="status"
            className="rounded-lg border border-amber-500/30 bg-amber-500/10 p-3 text-sm text-amber-900 dark:text-amber-200"
          >
            {notice}
          </p>
        )}
        <ProductPurchasePanel
          productId={product.id}
          slug={product.slug}
          title={product.title}
          quote={quote}
          viewer={viewer}
          earlierTotalPaise={earlierQuote?.totalPaise ?? null}
          review={ownReview}
          earlierUntil={earlierQuote ? product.struckUntil : null}
        />
        {viewer.kind !== "owner" && seller.kind === "expert" && seller.href && (
          <Link
            href={`${seller.href}#sessions`}
            className="block rounded-lg border p-3 text-sm transition-colors hover:bg-muted"
          >
            <span className="font-medium">
              Book a session with {seller.name ?? "this expert"}
            </span>
            <span className="block text-xs text-muted-foreground">
              Talk it through 1:1 or see their other services.
            </span>
          </Link>
        )}
        {user?.id && viewer.kind !== "owner" && (
          <ReportProductButton productId={product.id} />
        )}
      </aside>

      <div className="min-w-0 space-y-6 lg:col-start-1">
        <ProductDescription markdown={product.description} />

        {/* A buyer who holds it sees these files, with downloads, in the panel. */}
        {viewer.kind !== "owned" && (
          <section className="space-y-2">
            <h2 className="text-sm font-semibold">What you get</h2>
            {groupFilesBySection(product.sections, product.files).map(
              (group) => {
                const list = (
                  <ul
                    key={group.sectionId ?? "unsectioned"}
                    className="divide-y rounded-lg border text-sm"
                  >
                    {group.files.map((file) => (
                      <ProductFileItem key={file.id} file={file} />
                    ))}
                  </ul>
                );
                return group.title === null ? (
                  list
                ) : (
                  <div
                    key={group.sectionId ?? "unsectioned"}
                    className="space-y-1.5"
                  >
                    <FileSectionHeading
                      title={group.title}
                      entries={group.files.map(contentsEntry)}
                    />
                    {list}
                  </div>
                );
              },
            )}
          </section>
        )}

        <ProductReviews
          productId={product.id}
          view={reviews}
          sellerName={sellerName}
          managesProduct={viewer.kind === "owner"}
        />
      </div>
    </div>
  );
}
