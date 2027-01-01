import type { Metadata } from "next";
import { notFound } from "next/navigation";

import { BackLink, RuledRows } from "@/components/marketing/Reading";
import { PALETTES } from "@/components/marketing/palettes";
import { SUBHEADING, WRAP } from "@/components/marketing/Section";
import { Shell } from "@/components/marketing/Shell";
import { cn } from "@/utils/tailwind";

import { GuideTree } from "../_components/GuideTree";
import { StillStuck } from "../_components/StillStuck";
import {
  articleUrl,
  articlesForCategory,
  getCategory,
} from "../_data/support-content";

export const revalidate = 3600;

// No generateStaticParams: these pages render on demand and join the ISR
// cache instead of prerendering at build. #1795 added ~50 support URLs and the
// Netlify build OOM'd (exit 137 at static page 166/334, 8 GB container) —
// cumulative prerender RSS is the constraint, and these pages touch no DB so
// first-hit generation is fast. Sitemap still lists every URL for crawlers.

export async function generateMetadata({
  params,
}: {
  readonly params: Promise<{ category: string }>;
}): Promise<Metadata> {
  const { category } = await params;
  const data = getCategory(category);
  if (!data) return { title: "Topic not found" };
  return {
    title: `${data.title} | Familiarise Help Center`,
    description: data.description,
    alternates: { canonical: `/support/${category}` },
  };
}

export default async function SupportCategoryPage({
  params,
}: {
  readonly params: Promise<{ category: string }>;
}) {
  const { category } = await params;
  const data = getCategory(category);
  if (!data) notFound();
  const articles = articlesForCategory(category);

  return (
    <Shell palette={PALETTES.petrol}>
      <section
        className={cn(
          WRAP,
          "grid gap-x-14 pb-16 pt-6 md:pt-10 lg:grid-cols-[18rem_minmax(0,1fr)]",
        )}
      >
        <GuideTree topic={category} />
        <div className="min-w-0">
          <BackLink href="/support">Help centre</BackLink>
          <h1 className={cn(SUBHEADING, "mt-3")}>{data.heading}</h1>
          <p className="mb-6 mt-2 text-zinc-600">{data.description}</p>
          <RuledRows
            big
            rows={articles.map((article) => ({
              href: articleUrl(article),
              title: article.title,
              text: article.excerpt,
            }))}
          />
        </div>
      </section>
      <StillStuck />
    </Shell>
  );
}
