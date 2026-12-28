import Link from "next/link";

import { ArticleMeta } from "@/components/blog/ArticleMeta";
import { BlogSidebar } from "@/components/blog/BlogSidebar";
import { HEADING_OFFSET_CLASS } from "@/components/blog/article-classes";
import { OpeningSoon } from "@/components/explore/OpeningSoon";
import { PANEL_BUTTON } from "@/components/explore/WarmPanel";
import { H3, RULE } from "@/components/marketing/Reading";
import { SUBHEADING, WRAP } from "@/components/marketing/Section";
import { categoryTree } from "@/lib/blog/categories";
import type { Article } from "@/lib/blog/loader";
import { cn } from "@/utils/tailwind";

export function BlogHome({
  articles,
}: Readonly<{
  /** Newest first. */
  articles: readonly Article[];
}>) {
  const empty = articles.length === 0;
  return (
    <section
      className={cn(
        WRAP,
        "grid gap-x-14 pb-20 pt-8 md:pt-12",
        !empty && "lg:grid-cols-[18rem_minmax(0,1fr)]",
      )}
    >
      {!empty && <BlogSidebar articles={articles} />}
      <div className="min-w-0">
        <h1 className={SUBHEADING}>Blog</h1>
        <p className="mt-2 text-lg text-zinc-600">
          Practical articles for learners and experts.
        </p>
        {empty ? (
          <div className="mt-10">
            <OpeningSoon text="Articles for learners and experts will be here. Until then, you can take your question to an expert.">
              <Link href="/explore/experts" className={PANEL_BUTTON}>
                Find an expert
              </Link>
            </OpeningSoon>
          </div>
        ) : (
          <div className="mt-6">
            {categoryTree(articles).map((category) => (
              <section
                key={category.id}
                id={category.id}
                className={cn(RULE, "py-7", HEADING_OFFSET_CLASS)}
              >
                <h2 className={H3}>{category.title}</h2>
                <ul className="mt-4 grid gap-x-12 gap-y-7 md:grid-cols-2">
                  {category.subcategories.flatMap((subcategory) =>
                    subcategory.articles.map((article, index) => (
                      <li
                        key={article.slug}
                        id={index === 0 ? subcategory.id : undefined}
                        className={HEADING_OFFSET_CLASS}
                      >
                        <h3 className="text-lg font-bold leading-snug">
                          <Link
                            href={`/blog/${article.slug}`}
                            className="underline-offset-4 hover:underline"
                          >
                            {article.title}
                          </Link>
                        </h3>
                        <p className="mt-1.5">{article.description}</p>
                        <div className="mt-1.5 text-[0.9375rem]">
                          <ArticleMeta article={article} />
                        </div>
                      </li>
                    )),
                  )}
                </ul>
              </section>
            ))}
          </div>
        )}
      </div>
    </section>
  );
}
