import Image from "next/image";
import Link from "next/link";
import type { ReactNode } from "react";

import { ArticleMeta } from "@/components/blog/ArticleMeta";
import { Button } from "@/components/ui/button";
import { getAuthor, type Author } from "@/lib/blog/authors";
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

export function ArticleLayout({
  article,
  children,
}: Readonly<{ article: Article; children: ReactNode }>) {
  return (
    <article className="container mx-auto max-w-3xl px-4 py-8 sm:px-6 md:py-12">
      <nav aria-label="Breadcrumb" className="mb-6 text-sm">
        <Link
          href="/blog"
          className="text-muted-foreground hover:text-foreground"
        >
          Blog
        </Link>
      </nav>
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
  );
}
