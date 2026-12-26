import type { Metadata } from "next";
import { notFound } from "next/navigation";

import { ArticleBody } from "@/components/blog/ArticleBody";
import { ArticleLayout } from "@/components/blog/ArticleLayout";
import { PALETTES } from "@/components/marketing/palettes";
import { Shell } from "@/components/marketing/Shell";
import { visibleArticles } from "@/lib/blog/loader";
import { articleJsonLd, articleMetadata } from "@/lib/blog/seo";

// Built once from content/blog: nothing reads those files at run time.
export const dynamicParams = false;

type Props = { readonly params: Promise<{ slug: string }> };

const findArticle = (slug: string) =>
  visibleArticles().find((article) => article.slug === slug);

export function generateStaticParams() {
  return visibleArticles().map(({ slug }) => ({ slug }));
}

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  const article = findArticle((await params).slug);
  return article ? articleMetadata(article) : {};
}

export default async function BlogArticlePage({ params }: Props) {
  const article = findArticle((await params).slug);
  if (!article) notFound();

  return (
    <Shell palette={PALETTES.cobalt}>
      <ArticleLayout article={article} articles={visibleArticles()}>
        <script
          type="application/ld+json"
          dangerouslySetInnerHTML={{ __html: articleJsonLd(article) }}
        />
        <ArticleBody article={article} />
      </ArticleLayout>
    </Shell>
  );
}
