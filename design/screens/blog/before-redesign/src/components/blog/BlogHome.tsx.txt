import Link from "next/link";
import type { CSSProperties } from "react";

import { ArticleMeta } from "@/components/blog/ArticleMeta";
import { BlogSidebar } from "@/components/blog/BlogSidebar";
import { HEADING_OFFSET_CLASS } from "@/components/blog/article-classes";
import { OpeningSoon } from "@/components/explore/OpeningSoon";
import { PANEL_BUTTON } from "@/components/explore/WarmPanel";
import { PALETTES } from "@/components/marketing/palettes";
import { Badge } from "@/components/ui/badge";
import { categoryTree, placeOf } from "@/lib/blog/categories";
import type { Article } from "@/lib/blog/loader";
import { cn } from "@/utils/tailwind";

/** The blog has no page palette, so its one panel brings its own. */
const PANEL_COLOURS = {
  "--page-deep": PALETTES.cobalt.deep,
  "--page-soft": PALETTES.cobalt.soft,
} as CSSProperties;

function ArticleCard({
  article,
  lead = false,
}: Readonly<{ article: Article; lead?: boolean }>) {
  const Title = lead ? "h2" : "h3";
  return (
    <Link
      href={`/blog/${article.slug}`}
      className={cn(
        "flex h-full flex-col items-start gap-2 rounded-2xl border border-border bg-card p-5 shadow-elevation-1 transition-all hover:-translate-y-0.5 hover:shadow-elevation-2",
        lead && "md:p-8",
      )}
    >
      <Badge variant="secondary">{placeOf(article).subcategory.title}</Badge>
      <Title
        className={cn(
          "font-semibold leading-snug",
          lead ? "text-fluid-2xl md:text-fluid-3xl" : "text-fluid-lg",
        )}
      >
        {article.title}
      </Title>
      <p className={cn("text-muted-foreground", lead && "text-fluid-lg")}>
        {article.description}
      </p>
      <ArticleMeta article={article} />
    </Link>
  );
}

export function BlogHome({
  articles,
}: Readonly<{
  /** Newest first. */
  articles: readonly Article[];
}>) {
  const [lead] = articles;
  return (
    <div className="container mx-auto px-4 py-8 sm:px-6 md:py-12 lg:grid lg:grid-cols-[15rem_minmax(0,1fr)] lg:gap-10">
      <aside className="hidden lg:block">
        <div className="sticky top-24 max-h-[calc(100vh-7rem)] overflow-y-auto">
          <BlogSidebar articles={articles} />
        </div>
      </aside>
      <div className="min-w-0">
        <h1 className="text-fluid-4xl font-bold tracking-tight">Blog</h1>
        <p className="mt-3 text-fluid-lg text-muted-foreground">
          Practical articles for learners and experts.
        </p>
        {!lead ? (
          <div className="mt-10 text-zinc-950" style={PANEL_COLOURS}>
            <OpeningSoon text="Articles for learners and experts will be here. Until then, you can take your question to an expert.">
              <Link href="/explore/experts" className={PANEL_BUTTON}>
                Find an expert
              </Link>
            </OpeningSoon>
          </div>
        ) : (
          <>
            <div className="mt-8">
              <ArticleCard article={lead} lead />
            </div>
            {categoryTree(articles).map((category) => (
              <section
                key={category.id}
                id={category.id}
                className={`mt-12 ${HEADING_OFFSET_CLASS}`}
              >
                <h2 className="text-fluid-2xl font-semibold tracking-tight">
                  {category.title}
                </h2>
                <p className="mt-1 text-muted-foreground">
                  {category.description}
                </p>
                <ul className="mt-4 grid gap-4 md:grid-cols-2 xl:grid-cols-3">
                  {category.subcategories.flatMap((subcategory) =>
                    subcategory.articles.map((article, index) => (
                      <li
                        key={article.slug}
                        id={index === 0 ? subcategory.id : undefined}
                        className={HEADING_OFFSET_CLASS}
                      >
                        <ArticleCard article={article} />
                      </li>
                    )),
                  )}
                </ul>
              </section>
            ))}
          </>
        )}
      </div>
    </div>
  );
}
