import { Suspense } from "react";

import { ProductsFilters } from "@/components/explore/ProductsFilters";
import { ProductsGrid } from "@/components/explore/ProductsGrid";
import { ProductTopicChips } from "@/components/explore/ProductTopicChips";
import { Shell } from "@/components/marketing/Shell";
import { WRAP } from "@/components/marketing/Section";
import { listPublicDigitalProducts } from "@/lib/data/digital-products-public";
import { fallbackOnTransientDbError } from "@/lib/data/fail-open";
import {
  parseProductsQuery,
  type ProductsQuery,
} from "@/lib/explore/products-query";
import { countsWorthShowing } from "@/lib/explore/shelves";
import { cn } from "@/utils/tailwind";

const PALETTE = { deep: "#1c1a17", soft: "#ffe27a", line: "#e0b92e" };

/** Below this there is nothing to narrow, so no chips and no filters. */
const FILTERS_FROM = 6;

const PROMISES = [
  {
    title: "Yours to keep",
    text: "It stays in your library. If the seller replaces a file, you get the new one.",
  },
  {
    title: "Changed your mind?",
    text: "Full refund until you first download or play a file. Just ask our support team.",
  },
  {
    title: "Reviews from buyers",
    text: "People can review only after they’ve downloaded or played it.",
  },
];

/** How many products match, or null when the count could not be read. */
function countProducts(raw: Record<string, string>, domainId?: string) {
  return listPublicDigitalProducts(parseProductsQuery(raw), domainId)
    .then((page): number | null => page.total)
    .catch(
      fallbackOnTransientDbError<number | null>("product count", null, {
        perRequest: true,
      }),
    );
}

/** The products marketplace, whole or narrowed to one field. */
export async function ProductsLibrary({
  query,
  title,
  intro,
  basePath = "/explore/products",
  domainId,
}: Readonly<{
  query: ProductsQuery;
  title: string;
  intro: string;
  basePath?: string;
  domainId?: string;
}>) {
  const libraryTotal = await countProducts({});
  const total = domainId ? await countProducts({}, domainId) : libraryTotal;
  const free =
    total && total >= 10
      ? await countProducts({ price: "free" }, domainId)
      : null;
  const stats = countsWorthShowing([
    { key: "products", value: total ?? 0 },
    { key: "are free", value: free ?? 0 },
  ]);
  const filtered = Boolean(query.q || query.category || query.price);
  const enough = (count: number | null) =>
    count === null || count >= FILTERS_FROM;

  return (
    <Shell
      palette={PALETTE}
      cta={
        total === 0
          ? { label: "Find an expert", href: "/explore/experts" }
          : { label: "Browse products", href: "#products" }
      }
    >
      <header className={cn(WRAP, "pb-5 pt-8")}>
        <div className="grid items-end gap-x-14 gap-y-6 md:grid-cols-[minmax(0,1fr)_auto]">
          <div>
            <h1 className="text-balance font-headline text-[clamp(2.375rem,4.2vw,5.5rem)] font-extrabold leading-none tracking-[-0.045em]">
              {title}
            </h1>
            <p className="mt-2 font-headline text-[clamp(1.5rem,2.6vw,2.25rem)] font-extrabold leading-tight tracking-[-0.03em]">
              Pay once and keep it.
            </p>
            <p className="text-zinc-600">{intro}</p>
          </div>
          {stats.length > 0 && (
            <ul className="flex flex-wrap gap-x-[clamp(1.5rem,4vw,6rem)] gap-y-3">
              {stats.map((stat) => (
                <li key={stat.key}>
                  <span className="block font-headline text-[clamp(1.875rem,3.4vw,3.125rem)] font-extrabold leading-none tracking-[-0.04em]">
                    {stat.value.toLocaleString("en-IN")}
                  </span>
                  <span className="text-sm text-zinc-600">{stat.key}</span>
                </li>
              ))}
            </ul>
          )}
        </div>
      </header>

      <div
        id="products"
        className={cn(WRAP, "scroll-mt-[var(--header-height,5rem)] pb-14")}
      >
        <div className="flex flex-wrap items-center gap-x-6">
          {enough(libraryTotal) && (
            <ProductTopicChips activeId={domainId} total={libraryTotal} />
          )}
          {(filtered || enough(total)) && (
            <ProductsFilters query={query} basePath={basePath} />
          )}
        </div>
        <Suspense
          key={JSON.stringify(query)}
          fallback={
            <p className="py-24 text-center text-zinc-600">Loading products…</p>
          }
        >
          <ProductsGrid
            query={query}
            basePath={basePath}
            domainId={domainId}
            libraryTotal={libraryTotal}
          />
        </Suspense>
      </div>

      {/* Last on the page, so it runs straight into the black footer. */}
      {total !== 0 && (
        <section
          aria-labelledby="after-paying"
          className="bg-black pb-[clamp(2.5rem,4vw,4.5rem)] pt-[clamp(3rem,4vw,3.75rem)] text-white"
        >
          <div className={WRAP}>
            <h2
              id="after-paying"
              className="font-headline text-[clamp(2.125rem,4.4vw,6rem)] font-extrabold leading-none tracking-[-0.045em]"
            >
              Yours after one payment
            </h2>
            <ol className="mt-7 grid gap-7 md:grid-cols-3">
              {PROMISES.map((promise) => (
                <li
                  key={promise.title}
                  className="border-t-[1.5px] border-zinc-700 pt-4"
                >
                  <h3 className="mb-2 font-headline text-[clamp(1.625rem,2.6vw,2.375rem)] font-extrabold leading-tight tracking-[-0.03em]">
                    {promise.title}
                  </h3>
                  <p className="max-w-[34em] text-zinc-400">{promise.text}</p>
                </li>
              ))}
            </ol>
          </div>
        </section>
      )}
    </Shell>
  );
}
