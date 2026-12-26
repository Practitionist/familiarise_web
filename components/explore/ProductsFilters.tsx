import Link from "next/link";
import { ChevronDown, Search, X } from "lucide-react";
import {
  DIGITAL_PRODUCT_CATEGORY_LABEL,
  SELECTABLE_DIGITAL_PRODUCT_CATEGORIES,
} from "@/lib/digital-products/constants";
import {
  productsQueryString,
  type ProductsQuery,
} from "@/lib/explore/products-query";

// One height for every control, so the row lines up with the Apply button.
const CONTROL_HEIGHT = "h-14";
const SELECT_CLASS = `${CONTROL_HEIGHT} w-full appearance-none rounded-xl border-[1.5px] border-zinc-500 bg-white pl-3.5 pr-9 text-[0.9375rem]`;

/** A native select with its own arrow, so the arrow sits the same distance from the edge in every browser. */
function SelectBox({
  id,
  label,
  name,
  defaultValue,
  children,
}: Readonly<{
  id: string;
  label: string;
  name: string;
  defaultValue: string;
  children: React.ReactNode;
}>) {
  return (
    <div className="relative min-w-[10rem] flex-1 md:flex-none">
      <label htmlFor={id} className="sr-only">
        {label}
      </label>
      <select
        id={id}
        name={name}
        defaultValue={defaultValue}
        className={SELECT_CLASS}
      >
        {children}
      </select>
      <ChevronDown
        className="pointer-events-none absolute right-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground"
        aria-hidden
      />
    </div>
  );
}

const SORT_LABELS: Record<ProductsQuery["sort"], string> = {
  newest: "Newest",
  popular: "Most purchased",
  "price-asc": "Price: low to high",
  "price-desc": "Price: high to low",
};

/** One removable chip per active filter; each is a link that drops just that filter. */
function ActiveFilters({
  query,
  basePath,
}: Readonly<{ query: ProductsQuery; basePath: string }>) {
  const active: { label: string; drop: Partial<ProductsQuery> }[] = [];
  if (query.q) active.push({ label: `“${query.q}”`, drop: { q: undefined } });
  if (query.category) {
    active.push({
      label: DIGITAL_PRODUCT_CATEGORY_LABEL[query.category],
      drop: { category: undefined },
    });
  }
  if (query.price) {
    active.push({
      label: query.price === "free" ? "Free" : "Paid",
      drop: { price: undefined },
    });
  }
  if (active.length === 0) return null;
  return (
    <ul aria-label="Active filters" className="flex flex-wrap gap-2 pb-3">
      {active.map((chip) => (
        <li key={chip.label}>
          <Link
            href={`${basePath}${productsQueryString(query, { ...chip.drop, page: 1 })}`}
            aria-label={`Remove filter ${chip.label}`}
            className="inline-flex min-h-11 items-center gap-1.5 rounded-full bg-page-soft px-3.5 py-2 text-sm font-semibold"
          >
            {chip.label}
            <X className="h-3.5 w-3.5" aria-hidden />
          </Link>
        </li>
      ))}
    </ul>
  );
}

/** A plain GET form: filtering is a link a visitor can share, and needs no client JavaScript. */
export function ProductsFilters({
  query,
  basePath = "/explore/products",
}: Readonly<{ query: ProductsQuery; basePath?: string }>) {
  const filtered = Boolean(query.q || query.category || query.price);
  return (
    <div className="min-w-0 flex-[1_1_40rem]">
      <form
        method="get"
        role="search"
        aria-label="Filter digital products"
        className="flex flex-wrap items-center gap-3 py-3.5"
      >
        <div className="min-w-[14rem] flex-[1_1_100%] md:flex-1">
          <label htmlFor="products-q" className="sr-only">
            Search products
          </label>
          <div className="relative">
            <Search
              className="pointer-events-none absolute left-3.5 top-1/2 h-4 w-4 -translate-y-1/2 text-zinc-500"
              aria-hidden
            />
            <input
              id="products-q"
              name="q"
              type="search"
              defaultValue={query.q ?? ""}
              placeholder="Search by title or expert"
              maxLength={100}
              className={`${CONTROL_HEIGHT} w-full rounded-xl border-2 border-page-deep bg-white pl-10 pr-3 text-base`}
            />
          </div>
        </div>
        <SelectBox
          id="products-category"
          label="Category"
          name="category"
          defaultValue={query.category ?? ""}
        >
          <option value="">All categories</option>
          {SELECTABLE_DIGITAL_PRODUCT_CATEGORIES.map((value) => (
            <option key={value} value={value}>
              {DIGITAL_PRODUCT_CATEGORY_LABEL[value]}
            </option>
          ))}
        </SelectBox>
        <SelectBox
          id="products-price"
          label="Price"
          name="price"
          defaultValue={query.price ?? ""}
        >
          <option value="">Free and paid</option>
          <option value="free">Free</option>
          <option value="paid">Paid</option>
        </SelectBox>
        <SelectBox
          id="products-sort"
          label="Sort by"
          name="sort"
          defaultValue={query.sort}
        >
          {Object.entries(SORT_LABELS).map(([value, label]) => (
            <option key={value} value={value}>
              {label}
            </option>
          ))}
        </SelectBox>
        <button
          type="submit"
          className={`${CONTROL_HEIGHT} flex-1 rounded-xl bg-page-deep px-5 font-bold text-white focus-visible:outline focus-visible:outline-[3px] focus-visible:outline-offset-2 focus-visible:outline-page-deep md:flex-none`}
        >
          Apply
        </button>
        {filtered && (
          <Link
            href={basePath}
            className={`${CONTROL_HEIGHT} inline-flex items-center px-2 font-bold underline underline-offset-[5px]`}
          >
            Clear
          </Link>
        )}
      </form>
      <ActiveFilters query={query} basePath={basePath} />
    </div>
  );
}
