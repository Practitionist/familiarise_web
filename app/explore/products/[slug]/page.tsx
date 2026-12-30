import Image from "next/image";
import Link from "next/link";
import { notFound } from "next/navigation";
import type { Metadata } from "next";
import { ArrowLeft } from "lucide-react";

import prisma from "@/lib/prisma";
import { getOptionalSession } from "@/lib/auth-server";
import { formatFileSize } from "@/lib/documents/document-utils";
import { fileTypeLabel } from "@/lib/documents/file-policy";
import {
  getDigitalProductForViewer,
  getPublicDigitalProductBySlug,
  type PublicProduct,
  type PublicProductFile,
} from "@/lib/data/digital-products-public";
import {
  isOrgCatalogManager,
  sellerLabel,
} from "@/lib/digital-products/seller";
import { quoteDigitalProduct } from "@/lib/payments/pricing/digital-product-price";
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
import { ClosingBand } from "@/components/explore/details/ClosingBand";
import {
  DetailsFrame,
  DetailsPanel,
} from "@/components/explore/details/DetailsFrame";
import { DetailsSection } from "@/components/explore/details/DetailsSection";
import { Facts } from "@/components/explore/details/lists";
import { PhoneBar } from "@/components/explore/details/PhoneBar";
import {
  DISPLAY,
  SILVER,
  SUBTITLE,
  TEXT_LINK,
} from "@/components/explore/details/styles";
import { ProductCover } from "@/components/explore/ProductCover";
import { PALETTES } from "@/components/marketing/palettes";
import { Shell } from "@/components/marketing/Shell";
import {
  BuyerRatingForm,
  BuyerReviewProvider,
} from "@/components/digital-products/reviews/BuyerFilesWithReview";
import { formatCurrencyAmount } from "@/utils/formatting";
import { cn } from "@/utils/tailwind";
import {
  countSellerProductSales,
  readProductReview,
  readProductReviews,
} from "@/lib/data/digital-product-reviews";
import { readOwnReviewState } from "@/lib/digital-products/reviews";
import {
  pinnedReviewParamSchema,
  ratingSummaryText,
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

const HEAD = "pb-1 pr-3 text-sm font-semibold text-zinc-600";
const CELL = "block md:table-cell md:py-3.5 md:pr-3 md:align-middle";

/** "What you get": a table on a wide screen, one block per file on a phone. */
function FileTable({
  files,
  label,
}: Readonly<{ files: readonly PublicProductFile[]; label: string }>) {
  const timed = files.some((file) => formatRunningTime(file.durationSeconds));
  return (
    <table
      aria-label={label}
      className="block w-full border-b-[1.5px] border-page-line text-left md:table md:border-collapse"
    >
      <thead className="sr-only md:not-sr-only md:table-header-group">
        <tr>
          <th scope="col" className={HEAD}>
            File
          </th>
          <th scope="col" className={cn(HEAD, "md:w-36")}>
            Type
          </th>
          <th scope="col" className={cn(HEAD, "md:w-24")}>
            Size
          </th>
          {timed && (
            <th scope="col" className={cn(HEAD, "md:w-24")}>
              Length
            </th>
          )}
        </tr>
      </thead>
      <tbody className="block md:table-row-group">
        {files.map((file) => (
          <tr
            key={file.id}
            className="flex flex-wrap items-baseline gap-x-4 border-t-[1.5px] border-page-line py-3 md:table-row md:py-0"
          >
            <td className={cn(CELL, "w-full break-all md:w-auto")}>
              <b>{file.originalName}</b>
              {isDigitalProductVideo(file.mimeType) && (
                <span className="block text-sm text-zinc-600">
                  Plays in the app
                </span>
              )}
            </td>
            <td className={cn(CELL, "text-sm md:whitespace-nowrap")}>
              {fileTypeLabel(file)}
            </td>
            <td className={cn(CELL, "whitespace-nowrap text-sm")}>
              {formatFileSize(file.sizeBytes)}
            </td>
            {timed && (
              <td className={cn(CELL, "whitespace-nowrap text-sm")}>
                {formatRunningTime(file.durationSeconds)}
              </td>
            )}
          </tr>
        ))}
      </tbody>
    </table>
  );
}

function productFacts(product: PublicProduct) {
  const running = formatRunningTime(
    product.files.reduce((sum, file) => sum + (file.durationSeconds ?? 0), 0),
  );
  const count = product.files.length;
  const facts = [
    {
      label: "Category",
      value: DIGITAL_PRODUCT_CATEGORY_LABEL[product.category],
    },
  ];
  if (count > 0) {
    facts.push({
      label: "Files",
      value: `${count} ${count === 1 ? "file" : "files"}`,
    });
  }
  if (running) facts.push({ label: "Video", value: running });
  if (product.publishedAt) {
    facts.push({
      label: "Published",
      value: new Date(product.publishedAt).toLocaleDateString("en-IN", {
        dateStyle: "medium",
        timeZone: "Asia/Kolkata",
      }),
    });
  }
  return facts;
}

/** The phone bar's one action for this viewer; none for a seller. */
function barFor(
  viewer: ProductViewer,
  slug: string,
  total: number | null,
): { price: string; label: string; href: string } | null {
  if (viewer.kind === "owner") return null;
  if (viewer.kind === "owned") {
    return { price: "You own this", label: "Your files", href: "#buy" };
  }
  const price = total === null ? "Free" : formatCurrencyAmount(total, "INR");
  const signedOut = viewer.kind === "signed-out";
  if (total === null) {
    return {
      price,
      label: signedOut ? "Sign in to get it free" : "Get for free",
      href: signedOut ? signInHref(slug) : "#buy",
    };
  }
  return {
    price,
    label: signedOut ? "Sign in to buy" : `Buy for ${price}`,
    href: signedOut ? signInHref(slug) : "#buy",
  };
}

const signInHref = (slug: string) => {
  const back = encodeURIComponent(`/explore/products/${slug}`);
  return `/auth/signin?callbackUrl=${back}`;
};

const initials = (name: string) =>
  name
    .trim()
    .split(/\s+/)
    .slice(0, 2)
    .map((word) => word[0])
    .join("");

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
    alternates: { canonical: `/explore/products/${slug}` },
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
        : user.expertProfileId === product.creator.expertProfileId;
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
      : await quoteDigitalProduct(product.pricePaise);
  // A prospective buyer sees the recorded earlier price, quoted as the current one is.
  const earlierQuote =
    quote && viewer.kind !== "owner" && product.struckPricePaise !== null
      ? await quoteDigitalProduct(product.struckPricePaise)
      : null;

  const seller = product.creator;
  const sellerName = sellerLabel(seller);
  const breadcrumb =
    seller.kind === "expert" && seller.expertProfileId
      ? publicBreadcrumbItems(
          { id: seller.expertProfileId, name: seller.name },
          product.title,
        )
      : [
          { label: "Products", href: "/explore/products" },
          { label: sellerName, ...(seller.href ? { href: seller.href } : {}) },
          { label: product.title },
        ];
  const libraryHref = viewer.kind === "owned" ? viewer.libraryHref : null;

  const groups = groupFilesBySection(product.sections, product.files).filter(
    (group) => group.files.length > 0,
  );
  // A holder sees their files in the panel, with Play and Download.
  const listsFiles = viewer.kind !== "owned" && groups.length > 0;
  const about = Boolean(descriptionPlainText(product.description).trim());
  const paid = product.pricePaise > 0;
  const bar = barFor(viewer, product.slug, quote?.totalPaise ?? null);
  const hasVideo = product.files.some((file) =>
    isDigitalProductVideo(file.mimeType),
  );
  const menu = [
    about && { id: "about", label: "About" },
    listsFiles && { id: "get", label: "What you get" },
    paid && { id: "refunds", label: "Refunds" },
    { id: "maker", label: "Who made it" },
    { id: "reviews", label: "Reviews" },
  ].filter((item) => item !== false);

  const content = (
    <>
      <DetailsFrame
        menu={menu}
        menuLabel="Sections of this product"
        before={
          <div className="pt-4">
            <div className="flex flex-wrap items-center justify-between gap-x-4 [&_a]:py-3">
              <PublicBreadcrumb items={breadcrumb} />
              {libraryHref && (
                <Link href={libraryHref} className={cn(TEXT_LINK, "shrink-0")}>
                  <ArrowLeft className="h-4 w-4" aria-hidden />
                  Back to library
                </Link>
              )}
            </div>
            <div className="mt-4 grid gap-8 xl:grid-cols-[minmax(0,1.15fr)_minmax(0,1fr)] xl:items-start">
              <div className="mx-auto w-full max-w-sm xl:max-w-none">
                <ProductCover
                  title={product.title}
                  category={product.category}
                  seller={sellerName}
                  imagePath={product.coverImagePath}
                  sizes="(min-width: 1280px) 34vw, 24rem"
                />
              </div>
              <div className="min-w-0 break-words">
                <h1
                  className={cn(
                    DISPLAY,
                    "text-balance text-[clamp(2.25rem,3.4vw,4.5rem)] leading-[1.02]",
                  )}
                >
                  {product.title}
                </h1>
                {product.subtitle && (
                  <p className="mt-4 max-w-[26em] text-fluid-lg">
                    {product.subtitle}
                  </p>
                )}
                <p className="mt-5">
                  By{" "}
                  {seller.href ? (
                    <Link href={seller.href} className={TEXT_LINK}>
                      {sellerName}
                    </Link>
                  ) : (
                    <b>{sellerName}</b>
                  )}
                </p>
                {(seller.headline || sellerSales > 0) && (
                  <p className="text-zinc-600">
                    {[seller.headline, sellerSalesText(sellerSales)]
                      .filter(Boolean)
                      .join("")
                      .replace(/^ · /, "")}
                  </p>
                )}
                {reviews.rating && (
                  <a href="#reviews" className={TEXT_LINK}>
                    ★ {ratingSummaryText(reviews.rating, reviews.reviewCount)}
                  </a>
                )}
                <Facts
                  facts={productFacts(product)}
                  className="mt-5 md:grid-cols-2"
                />
              </div>
            </div>
          </div>
        }
        panel={
          <DetailsPanel id="buy" label="Get this product">
            {notice && (
              <p
                role="status"
                className="mb-4 border-b-[1.5px] border-page-line pb-3 font-semibold"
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
              earlierUntil={earlierQuote ? product.struckUntil : null}
            />
            {viewer.kind !== "owner" &&
              seller.kind === "expert" &&
              seller.href && (
                <div className="mt-4 border-t-[1.5px] border-page-line pt-2">
                  <Link
                    href={`${seller.href}#booking-card`}
                    className={TEXT_LINK}
                  >
                    Book a session with {seller.name ?? "this expert"}
                  </Link>
                  <p className="text-sm">
                    Talk it through 1:1 or see their other services.
                  </p>
                </div>
              )}
            {user?.id && viewer.kind !== "owner" && (
              <div className="mt-2 [&_button]:min-h-11 [&_button]:px-0 [&_button]:text-zinc-700">
                <ReportProductButton productId={product.id} />
              </div>
            )}
          </DetailsPanel>
        }
      >
        {about && (
          <DetailsSection id="about" title="About this product">
            <ProductDescription markdown={product.description} />
          </DetailsSection>
        )}

        {listsFiles && (
          <DetailsSection id="get" title="What you get">
            <div className="space-y-9">
              {groups.map((group) => (
                <div key={group.sectionId ?? "unsectioned"}>
                  {group.title !== null && (
                    <h3 className={cn(SUBTITLE, "break-words")}>
                      {group.title}
                    </h3>
                  )}
                  <p className="mb-3 text-zinc-600">
                    {contentsLine(group.files.map(contentsEntry))}
                  </p>
                  <FileTable
                    files={group.files}
                    label={group.title ?? "Files"}
                  />
                </div>
              ))}
            </div>
            <p className="mt-4 text-sm text-zinc-600">
              {hasVideo && "Videos play in the app. "}If the maker replaces a
              file, buyers get the new one.
            </p>
          </DetailsSection>
        )}

        {paid && (
          <div
            className={cn(
              "mt-[clamp(3rem,5vw,5.25rem)] rounded-[30px] bg-black px-6 pb-8 text-white md:px-10",
              "[&>section]:pt-8",
            )}
          >
            <DetailsSection id="refunds" title="Refunds">
              <p className="text-balance font-headline text-[clamp(1.875rem,3.4vw,4rem)] font-extrabold leading-[1.06] tracking-[-0.04em]">
                <span className={SILVER}>
                  Full refund until you first download or play a file.
                </span>{" "}
                Just ask our support team.
              </p>
            </DetailsSection>
          </div>
        )}

        <DetailsSection id="maker" title="Who made it">
          <div className="flex flex-col gap-5 border-y-[1.5px] border-page-line py-6 md:flex-row">
            <div className="relative flex h-24 w-24 flex-none items-center justify-center overflow-hidden rounded-full bg-page-deep font-headline text-3xl font-extrabold text-white">
              {seller.image ? (
                <Image
                  src={seller.image}
                  alt={sellerName}
                  fill
                  sizes="96px"
                  className="object-cover"
                />
              ) : (
                <span aria-hidden="true">{initials(sellerName)}</span>
              )}
            </div>
            <div className="min-w-0 break-words">
              <h3 className={SUBTITLE}>{sellerName}</h3>
              {seller.headline && (
                <p className="font-semibold">{seller.headline}</p>
              )}
              {sellerSales > 0 && (
                <p className="text-zinc-600">
                  {sellerSalesText(sellerSales).replace(/^ · /, "")}
                </p>
              )}
              {seller.href && (
                <Link href={seller.href} className={TEXT_LINK}>
                  {seller.kind === "expert"
                    ? "View the full profile"
                    : "View the organisation"}
                </Link>
              )}
            </div>
          </div>
        </DetailsSection>
      </DetailsFrame>

      <ClosingBand id="reviews" labelledBy="product-reviews">
        <ProductReviews
          productId={product.id}
          view={reviews}
          sellerName={sellerName}
          managesProduct={viewer.kind === "owner"}
        >
          {viewer.kind === "owned" && (
            <BuyerRatingForm productId={product.id} />
          )}
        </ProductReviews>
      </ClosingBand>
    </>
  );

  return (
    <Shell palette={PALETTES.butter}>
      {viewer.kind === "owned" ? (
        <BuyerReviewProvider productId={product.id} review={ownReview}>
          {content}
        </BuyerReviewProvider>
      ) : (
        content
      )}
      {bar && <PhoneBar panelId="buy" {...bar} />}
    </Shell>
  );
}
