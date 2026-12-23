import Image from "next/image";
import Link from "next/link";
import type { ReactNode } from "react";

import { ArticleMeta } from "@/components/blog/ArticleMeta";
import { BlogSidebar } from "@/components/blog/BlogSidebar";
import { OnThisPage } from "@/components/blog/OnThisPage";
import { Button } from "@/components/ui/button";
import { getAuthor, type Author } from "@/lib/blog/authors";
import { placeOf } from "@/lib/blog/categories";
import type { Article } from "@/lib/blog/loader";

function AuthorCard({ author }: Readonly<{ author: Author }>) {
  const href = author.expertProfileId
    ? `/explore/experts/${author.expertProfileId}`
    : "/explore/experts";
  return (
    <aside className="mt-12 flex flex-col gap-4 rounded-2xl border border-border bg-card p-5 shadow-elevation-1 sm:flex-row sm:items-center sm:justify-between">
      <div>
        <p className="font-semibold">{author.name}</p>
        <p className="text-sm text-muted-foreground">{author.bio}</p>
      </div>
      <Button asChild className="shrink-0">
        <Link href={href}>
          {author.expertProfileId ? "Book a session" : "Find an expert"}
        </Link>
      </Button>
    </aside>
  );
}

function Breadcrumb({ article }: Readonly<{ article: Article }>) {
  const { category, subcategory } = placeOf(article);
  const crumbs = [
    { href: "/blog", title: "Blog" },
    { href: `/blog#${category.id}`, title: category.title },
    { href: `/blog#${subcategory.id}`, title: subcategory.title },
  ];
  return (
    <nav aria-label="Breadcrumb" className="mb-6 text-sm">
      <ol className="flex flex-wrap items-center gap-x-2 text-muted-foreground">
        {crumbs.map(({ href, title }, index) => (
          <li key={href} className="flex items-center gap-x-2">
            {index > 0 && <span aria-hidden>/</span>}
            <Link href={href} className="hover:text-foreground">
              {title}
            </Link>
          </li>
        ))}
      </ol>
    </nav>
  );
}

const DISCLOSURE = "mb-4 rounded-2xl border border-border bg-card p-4";

export function ArticleLayout({
  article,
  articles,
  children,
}: Readonly<{
  article: Article;
  /** What the sidebar lists. */
  articles: readonly Article[];
  children: ReactNode;
}>) {
  const hasHeadings = article.headings.length > 0;
  return (
    <div className="container mx-auto px-4 py-8 sm:px-6 md:py-12 lg:grid lg:grid-cols-[15rem_minmax(0,1fr)] lg:gap-10 xl:grid-cols-[15rem_minmax(0,1fr)_14rem]">
      <aside className="hidden lg:block">
        <div className="sticky top-24 max-h-[calc(100vh-7rem)] overflow-y-auto">
          <BlogSidebar articles={articles} current={article.slug} />
        </div>
      </aside>
      <div className="mx-auto w-full min-w-0 max-w-3xl">
        <details className={`${DISCLOSURE} lg:hidden`}>
          <summary className="cursor-pointer font-semibold">
            All articles
          </summary>
          <div className="mt-3">
            <BlogSidebar articles={articles} current={article.slug} />
          </div>
        </details>
        {hasHeadings && (
          <details className={`${DISCLOSURE} xl:hidden`}>
            <summary className="cursor-pointer font-semibold">
              On this page
            </summary>
            <div className="mt-3">
              <OnThisPage headings={article.headings} />
            </div>
          </details>
        )}
        <article>
          <Breadcrumb article={article} />
          <header className="mb-8 space-y-3">
            <h1 className="text-fluid-3xl font-bold tracking-tight md:text-fluid-4xl">
              {article.title}
            </h1>
            <p className="text-fluid-lg text-muted-foreground">
              {article.description}
            </p>
            <ArticleMeta article={article} />
          </header>
          {article.cover && (
            <Image
              src={article.cover.src}
              alt={article.cover.alt}
              width={0}
              height={0}
              sizes="(min-width: 768px) 48rem, 100vw"
              unoptimized
              priority
              className="mb-8 h-auto w-full rounded-2xl border border-border"
            />
          )}
          {children}
          <AuthorCard author={getAuthor(article.author)} />
        </article>
      </div>
      {hasHeadings && (
        <aside className="hidden xl:block">
          <div className="sticky top-24 max-h-[calc(100vh-7rem)] overflow-y-auto">
            <p className="mb-3 text-sm font-semibold">On this page</p>
            <OnThisPage headings={article.headings} />
          </div>
        </aside>
      )}
    </div>
  );
}
