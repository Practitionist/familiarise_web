import Link from "next/link";
import { ProductCover } from "@/components/explore/ProductCover";
import { OpeningSoon } from "@/components/explore/OpeningSoon";
import {
  PANEL_BUTTON,
  PANEL_LINK,
  WarmPanel,
} from "@/components/explore/WarmPanel";
import { listPublicDigitalProducts } from "@/lib/data/digital-products-public";
import { sellerLabel } from "@/lib/digital-products/seller";
import {
  productsQueryString,
  type ProductsQuery,
} from "@/lib/explore/products-query";
import { DIGITAL_PRODUCT_CATEGORY_LABEL } from "@/lib/digital-products/constants";
import { ProductCardPrice } from "@/components/digital-products/StruckPrice";
import { isPlatformGstRegistered } from "@/lib/pdf/supplier";
import { RatingBadge } from "@/components/digital-products/reviews/StarRating";

const FOCUS =
  "focus-visible:outline focus-visible:outline-[3px] focus-visible:outline-offset-2 focus-visible:outline-page-deep";
const PAGER = `inline-flex min-h-12 items-center rounded-xl border-2 px-5 font-bold ${FOCUS}`;

function initials(name: string): string {
  return name
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((word) => word[0].toUpperCase())
    .join("");
}

export async function ProductsGrid({
  query,
  basePath = "/explore/products",
  domainId,
  libraryTotal,
}: Readonly<{
  query: ProductsQuery;
  /** The page's own path, so paging links stay on a topic page. */
  basePath?: string;
  domainId?: string;
  /** Everything on sale in any field; null when it could not be counted. */
  libraryTotal?: number | null;
}>) {
  const {
    items: products,
    total,
    page,
    perPage,
  } = await listPublicDigitalProducts(query, domainId);
  const gstRegistered = isPlatformGstRegistered();
  const filtered = Boolean(query.q || query.category || query.price);

  if (products.length === 0 && page > 1 && total > 0) {
    return (
      <WarmPanel
        title="That page has no products"
        text="The list ends before this page."
      >
        <Link
          href={`${basePath}${productsQueryString(query, { page: 1 })}`}
          className={PANEL_BUTTON}
        >
          Back to the first page
        </Link>
      </WarmPanel>
    );
  }

  if (products.length === 0 && filtered) {
    const active = [
      query.q && `“${query.q}”`,
      query.category && DIGITAL_PRODUCT_CATEGORY_LABEL[query.category],
      query.price && (query.price === "free" ? "Free" : "Paid"),
    ].filter(Boolean);
    return (
      <WarmPanel
        title="No products match your search"
        text={`You’re filtering by ${active.join(", ")}.`}
      >
        <Link href={basePath} className={PANEL_BUTTON}>
          Clear filters
        </Link>
      </WarmPanel>
    );
  }

  if (products.length === 0 && domainId && libraryTotal !== 0) {
    return (
      <WarmPanel
        title="Nothing from this field right now"
        text="Other fields have some, and an expert in this one can help you directly."
      >
        <Link href="/explore/products" className={PANEL_BUTTON}>
          See all products
        </Link>
        <Link href="/explore/experts" className={PANEL_LINK}>
          Find an expert
        </Link>
      </WarmPanel>
    );
  }

  if (products.length === 0) {
    return (
      <OpeningSoon text="Guides, templates and packs from experts will be here. Until then, you can ask an expert your question one to one.">
        <Link href="/explore/experts" className={PANEL_BUTTON}>
          Find an expert
        </Link>
        <Link href="/become-an-expert" className={PANEL_LINK}>
          Become an expert
        </Link>
      </OpeningSoon>
    );
  }

  const firstShown = (page - 1) * perPage + 1;
  const lastShown = firstShown + products.length - 1;
  const pages = Math.ceil(total / perPage);
  const hasPrevious = page > 1;
  const hasNext = lastShown < total;

  return (
    <div>
      <h2
        className="my-4 font-headline text-[1.75rem] font-extrabold tracking-[-0.03em]"
        aria-live="polite"
      >
        Showing {firstShown}–{lastShown} of {total}
      </h2>
      {/* Fixed column counts, so a few covers stay cover-sized and sit left. */}
      <ul className="grid grid-cols-2 gap-x-3.5 gap-y-8 md:grid-cols-3 md:gap-x-6 md:gap-y-10 lg:grid-cols-4 xl:grid-cols-5 [@media(min-width:1800px)]:grid-cols-6 [@media(min-width:2400px)]:grid-cols-8">
        {products.map((product) => {
          const seller = sellerLabel(product.creator);
          return (
            <li key={product.id} className="min-w-0 max-w-[22rem]">
              <article className="group relative flex h-full flex-col gap-2 text-sm md:text-[0.9375rem]">
                <ProductCover
                  title={product.title}
                  category={product.category}
                  seller={seller}
                  imagePath={product.coverImagePath}
                />
                <p className="text-sm text-zinc-600">
                  {DIGITAL_PRODUCT_CATEGORY_LABEL[product.category]} ·{" "}
                  {product.fileCount}{" "}
                  {product.fileCount === 1 ? "file" : "files"}
                </p>
                <h3 className="text-[0.9375rem] font-bold leading-snug md:text-lg">
                  <Link
                    href={`/explore/products/${product.slug}`}
                    className="after:absolute after:inset-0 group-hover:underline"
                  >
                    {product.title}
                  </Link>
                </h3>
                <p className="flex flex-wrap items-baseline gap-x-2.5 whitespace-nowrap font-headline text-2xl font-extrabold md:text-3xl [&>s]:font-sans [&>s]:text-sm">
                  <ProductCardPrice
                    pricePaise={product.pricePaise}
                    struckPricePaise={product.struckPricePaise}
                    struckUntil={product.struckUntil}
                    gstRegistered={gstRegistered}
                  />
                </p>
                <p>
                  <RatingBadge rating={product.rating} />
                </p>
                <p className="flex min-w-0 items-center gap-2.5">
                  <span
                    aria-hidden="true"
                    className="hidden h-9 w-9 flex-none place-items-center rounded-full bg-page-deep text-xs font-bold text-white md:grid"
                  >
                    {initials(seller)}
                  </span>
                  {product.creator.href ? (
                    <Link
                      href={product.creator.href}
                      className={`relative z-10 inline-flex min-h-11 min-w-0 items-center font-bold underline-offset-4 hover:underline ${FOCUS}`}
                    >
                      <span className="truncate">{seller}</span>
                    </Link>
                  ) : (
                    <span className="truncate font-bold">{seller}</span>
                  )}
                </p>
                {product.subtitle && (
                  <details className="group/more relative z-10">
                    <summary
                      className={`flex min-h-11 cursor-pointer list-none items-center gap-2.5 font-bold [&::-webkit-details-marker]:hidden ${FOCUS}`}
                    >
                      <span>What’s inside</span>
                      <span aria-hidden="true" className="text-xl">
                        <span className="group-open/more:hidden">+</span>
                        <span className="hidden group-open/more:inline">−</span>
                      </span>
                    </summary>
                    <p className="pb-2">{product.subtitle}</p>
                  </details>
                )}
              </article>
            </li>
          );
        })}
      </ul>
      {(hasPrevious || hasNext) && (
        <nav
          aria-label="Pagination"
          className="flex flex-wrap items-center justify-center gap-4 pt-11"
        >
          {hasPrevious ? (
            <Link
              href={`${basePath}${productsQueryString(query, { page: page - 1 })}`}
              rel="prev"
              className={`${PAGER} border-page-deep`}
            >
              Previous
            </Link>
          ) : (
            <span
              aria-hidden="true"
              className={`${PAGER} border-zinc-300 bg-zinc-200 text-zinc-600`}
            >
              Previous
            </span>
          )}
          <span>
            Page {page} of {pages}
          </span>
          {hasNext ? (
            <Link
              href={`${basePath}${productsQueryString(query, { page: page + 1 })}`}
              rel="next"
              className={`${PAGER} border-page-deep`}
            >
              Next
            </Link>
          ) : (
            <span
              aria-hidden="true"
              className={`${PAGER} border-zinc-300 bg-zinc-200 text-zinc-600`}
            >
              Next
            </span>
          )}
        </nav>
      )}
    </div>
  );
}
