/** How the Purchases list is searched, filtered and ordered. Pure and client-safe. */

import type { LibraryProduct } from "@/lib/data/digital-product-library";

export type PurchaseSort = "new" | "name" | "seller";

export const PURCHASE_SORTS: readonly { value: PurchaseSort; label: string }[] =
  [
    { value: "new", label: "Newest first" },
    { value: "name", label: "Name" },
    { value: "seller", label: "Seller" },
  ];

const byNewest = (a: LibraryProduct, b: LibraryProduct) =>
  b.purchasedAt.getTime() - a.purchasedAt.getTime();

const ORDER: Record<
  PurchaseSort,
  (a: LibraryProduct, b: LibraryProduct) => number
> = {
  new: byNewest,
  name: (a, b) => a.title.localeCompare(b.title) || byNewest(a, b),
  seller: (a, b) =>
    (a.creatorName ?? "").localeCompare(b.creatorName ?? "") || byNewest(a, b),
};

export function shownPurchases(
  products: readonly LibraryProduct[],
  view: { search: string; category: string; sort: PurchaseSort },
): LibraryProduct[] {
  const needle = view.search.trim().toLowerCase();
  return products
    .filter(
      (p) =>
        (!view.category || p.category === view.category) &&
        `${p.title} ${p.creatorName ?? ""}`.toLowerCase().includes(needle),
    )
    .sort(ORDER[view.sort]);
}
