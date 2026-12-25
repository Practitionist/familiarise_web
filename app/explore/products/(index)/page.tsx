import { ProductsLibrary } from "@/components/explore/ProductsLibrary";
import { parseProductsQuery } from "@/lib/explore/products-query";

export const metadata = {
  title: "Digital products | Familiarise",
  description:
    "E-books, templates and packs from experts. Pay once and keep it.",
  alternates: { canonical: "/explore/products" },
};

export default async function ExploreProductsPage({
  searchParams,
}: Readonly<{
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}>) {
  const query = parseProductsQuery(await searchParams);

  return (
    <ProductsLibrary
      query={query}
      title="Digital products"
      intro="Guides, templates and packs made by experts."
    />
  );
}
