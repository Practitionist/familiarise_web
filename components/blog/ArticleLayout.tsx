import Image from "next/image";
import Link from "next/link";
import type { ReactNode } from "react";

import { ArticleMeta } from "@/components/blog/ArticleMeta";
import { BlogSidebar } from "@/components/blog/BlogSidebar";
import { OnThisPage } from "@/components/blog/OnThisPage";
import { PRIMARY } from "@/components/explore/details/styles";
import { BackLink, H3, RuledRows } from "@/components/marketing/Reading";
import { LEAD, SUBHEADING, WRAP } from "@/components/marketing/Section";
import { getAuthor, type Author } from "@/lib/blog/authors";
import { placeOf } from "@/lib/blog/categories";
import type { Article } from "@/lib/blog/loader";
import { cn } from "@/utils/tailwind";

function AuthorCard({ author }: Readonly<{ author: Author }>) {
  const { name, bio, expertProfileId } = author;
  return (
    <aside className="mt-14 max-w-[42em] rounded-[20px] bg-page-soft p-6 md:p-8">
      <p className={H3}>
        {expertProfileId ? `Ask ${name}` : "Have a question of your own?"}
      </p>
      <p className="mt-2">
        {expertProfileId
          ? bio
          : `An expert who does this work can answer it on a call. This article is by the ${name.replace("Team", "team")}, the people who build Familiarise.`}
      </p>
      <Link
        href={
          expertProfileId
            ? `/explore/experts/${expertProfileId}`
            : "/explore/experts"
        }
        className={cn(PRIMARY, "mt-5 w-full sm:w-auto")}
      >
        {expertProfileId ? "Book a session" : "Find an expert"}
      </Link>
    </aside>
  );
}

/** Mid-sentence case, leaving names such as "SaaS" and "AI" as they are. */
const inSentence = (title: string) =>
  /^[A-Z][a-z]*(\s|$)/.test(title)
    ? title.charAt(0).toLowerCase() + title.slice(1)
    : title;

/** Two more to read, from the same category first. */
function readNext(article: Article, articles: readonly Article[]) {
  const others = articles.filter(({ slug }) => slug !== article.slug);
  return [
    ...others.filter(({ category }) => category === article.category),
    ...others.filter(({ category }) => category !== article.category),
  ].slice(0, 2);
}

export function ArticleLayout({
  article,
  articles,
  children,
}: Readonly<{
  article: Article;
  /** What the side menu lists. */
  articles: readonly Article[];
  children: ReactNode;
}>) {
  const hasHeadings = article.headings.length > 0;
  const { category, subcategory } = placeOf(article);
  const next = readNext(article, articles);
  return (
    <div
      className={cn(
        WRAP,
        "grid gap-x-12 pb-16 pt-6 md:pt-10 lg:grid-cols-[18rem_minmax(0,1fr)] xl:grid-cols-[18rem_minmax(0,1fr)_14rem]",
      )}
    >
      <BlogSidebar articles={articles} current={article.slug} />
      <article className="min-w-0">
        <BackLink href="/blog">All articles</BackLink>
        <p className="mt-4 text-zinc-600">
          {category.title}: {inSentence(subcategory.title)}
        </p>
        <header>
          <h1 className={cn(SUBHEADING, "mt-1.5 max-w-[17em]")}>
            {article.title}
          </h1>
          <p className={cn(LEAD, "mt-4")}>{article.description}</p>
          <div className="mt-4">
            <ArticleMeta article={article} />
          </div>
        </header>
        {hasHeadings && (
          <details className="mt-6 max-w-[42em] border-y-[1.5px] border-page-line xl:hidden">
            <summary className="flex min-h-12 cursor-pointer items-center font-bold">
              On this page
            </summary>
            <div className="pb-3">
              <OnThisPage headings={article.headings} />
            </div>
          </details>
        )}
        <div className="mt-9 max-w-[42em]">
          {article.cover && (
            <Image
              src={article.cover.src}
              alt={article.cover.alt}
              width={0}
              height={0}
              sizes="(min-width: 768px) 45rem, 100vw"
              unoptimized
              priority
              className="mb-8 h-auto w-full rounded-2xl border border-border"
            />
          )}
          {children}
        </div>
        <AuthorCard author={getAuthor(article.author)} />
        {next.length > 0 && (
          <div className="mt-12 max-w-[42em]">
            <h2 className="mb-2 font-bold">Read next</h2>
            <RuledRows
              rows={next.map((other) => ({
                href: `/blog/${other.slug}`,
                title: other.title,
                text: other.description,
              }))}
            />
          </div>
        )}
      </article>
      {hasHeadings && (
        <aside className="hidden xl:block">
          <div className="sticky top-28 max-h-[calc(100vh-8rem)] overflow-y-auto">
            <p className="font-bold">On this page</p>
            <OnThisPage headings={article.headings} />
          </div>
        </aside>
      )}
    </div>
  );
}
