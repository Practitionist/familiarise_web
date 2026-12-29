import type { Metadata } from "next";
import { notFound } from "next/navigation";

import { OnThisPage } from "@/components/blog/OnThisPage";
import { HEADING_OFFSET_CLASS } from "@/components/blog/article-classes";
import { BackLink, H3, RuledRows } from "@/components/marketing/Reading";
import { PALETTES } from "@/components/marketing/palettes";
import { SUBHEADING, WRAP } from "@/components/marketing/Section";
import { Shell } from "@/components/marketing/Shell";
import { cn } from "@/utils/tailwind";

import { ArticleActions } from "../../_components/ArticleActions";
import { GuideTree } from "../../_components/GuideTree";
import { StillStuck } from "../../_components/StillStuck";
import {
  articleUrl,
  getArticle,
  getCategory,
  relatedArticles,
  sectionId,
  updatedMonth,
} from "../../_data/support-content";

export const revalidate = 3600;

// No generateStaticParams — same build-OOM rationale as [category]/page.tsx:
// on-demand ISR instead of build-time prerender for all 41 articles.

export async function generateMetadata({
  params,
}: {
  readonly params: Promise<{ category: string; slug: string }>;
}): Promise<Metadata> {
  const { category, slug } = await params;
  const article = getArticle(category, slug);
  if (!article) return { title: "Article not found" };
  return {
    title: `${article.title} | Familiarise Help Center`,
    description: article.excerpt,
    alternates: { canonical: `/support/${category}/${slug}` },
  };
}

export default async function SupportArticlePage({
  params,
}: {
  readonly params: Promise<{ category: string; slug: string }>;
}) {
  const { category, slug } = await params;
  const article = getArticle(category, slug);
  if (!article) notFound();
  const categoryData = getCategory(category);
  if (!categoryData) notFound();
  const related = relatedArticles(article);

  const jsonLd = {
    "@context": "https://schema.org",
    "@type": "Article",
    headline: article.title,
    description: article.excerpt,
    dateModified: updatedMonth(article),
  };
  return (
    <Shell palette={PALETTES.petrol}>
      <script
        type="application/ld+json"
        dangerouslySetInnerHTML={{ __html: JSON.stringify(jsonLd) }}
      />
      <section
        className={cn(
          WRAP,
          "grid gap-x-12 pb-16 pt-6 md:pt-10 lg:grid-cols-[18rem_minmax(0,1fr)] xl:grid-cols-[18rem_minmax(0,1fr)_14rem]",
        )}
      >
        <GuideTree topic={category} current={article.slug} />
        <article className="min-w-0">
          <BackLink href={`/support/${category}`}>
            {categoryData.heading}
          </BackLink>
          <h1 className={cn(SUBHEADING, "mt-3 max-w-[18em]")}>
            {article.title}
          </h1>
          <p className="mt-3 text-zinc-600">Updated {article.updated}</p>
          <div className="mt-7 max-w-[41em] space-y-9 break-words text-[1.0625rem] leading-[1.7]">
            {article.sections.map((section) => (
              <section
                key={section.heading}
                id={sectionId(section.heading)}
                className={cn(HEADING_OFFSET_CLASS, "space-y-4")}
              >
                <h2 className={H3}>{section.heading}</h2>
                {section.paragraphs.map((p) => (
                  <p key={p.slice(0, 48)}>{p}</p>
                ))}
                {section.list && (
                  <ul className="list-disc space-y-2 pl-6 marker:text-page-deep">
                    {section.list.map((item) => (
                      <li key={item.slice(0, 48)}>{item}</li>
                    ))}
                  </ul>
                )}
              </section>
            ))}
          </div>
          <div className="mt-8">
            <ArticleActions article={article} />
          </div>
          {related.length > 0 && (
            <div className="mt-12 max-w-[41em]">
              <h2 className="mb-2 font-bold">Read next</h2>
              <RuledRows
                rows={related.map((r) => ({
                  href: articleUrl(r),
                  title: r.title,
                  text: r.excerpt,
                }))}
              />
            </div>
          )}
        </article>
        <aside className="hidden xl:block">
          <div className="sticky top-28">
            <p className="font-bold">On this page</p>
            <OnThisPage
              headings={article.sections.map((section) => ({
                id: sectionId(section.heading),
                text: section.heading,
                level: 2,
              }))}
            />
          </div>
        </aside>
      </section>
      {/* The form arrives with the guide's own category already chosen. */}
      <StillStuck
        contactHref={`/contactus?category=${encodeURIComponent(article.contactCategory)}`}
      />
    </Shell>
  );
}
