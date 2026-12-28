import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { ProductsLibrary } from "@/components/explore/ProductsLibrary";
import { getExpertsMetadata } from "@/lib/data/explore-experts";
import { findDomainBySlug, productTopicPath } from "@/lib/explore/domain-slug";
import { parseProductsQuery } from "@/lib/explore/products-query";

type Params = Promise<{ domain: string }>;
type SearchParams = Promise<Record<string, string | string[] | undefined>>;

async function loadDomain(slug: string) {
  const { domains } = await getExpertsMetadata();
  return findDomainBySlug(domains, slug) ?? null;
}

export async function generateMetadata({
  params,
}: Readonly<{ params: Params }>): Promise<Metadata> {
  const domain = await loadDomain((await params).domain).catch(() => null);
  if (!domain) return { robots: { index: false } };
  const title = `${domain.name} digital products | Familiarise`;
  const description = `E-books, templates and packs from ${domain.name.toLowerCase()} experts. Pay once and keep it.`;
  return {
    title,
    description,
    alternates: { canonical: productTopicPath(domain.name) },
    openGraph: { title, description, url: productTopicPath(domain.name) },
  };
}

export default async function ProductsByFieldPage({
  params,
  searchParams,
}: Readonly<{ params: Params; searchParams: SearchParams }>) {
  const domain = await loadDomain((await params).domain);
  if (!domain) notFound();
  const query = parseProductsQuery(await searchParams);
  const basePath = productTopicPath(domain.name);

  return (
    <ProductsLibrary
      query={query}
      title={`${domain.name} digital products`}
      intro={`Guides, templates and packs made by ${domain.name.toLowerCase()} experts.`}
      basePath={basePath}
      domainId={domain.id}
    />
  );
}
