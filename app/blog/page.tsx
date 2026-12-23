import type { Metadata } from "next";
import Link from "next/link";

import { ArticleMeta } from "@/components/blog/ArticleMeta";
import { visibleArticles } from "@/lib/blog/loader";

export const dynamic = "force-static";

export const metadata: Metadata = {
  title: "Blog | Familiarise",
  description:
    "Practical articles for learners and experts on sessions, pricing, technology, business and finance.",
  alternates: {
    canonical: `${process.env.NEXT_PUBLIC_APP_URL ?? "http://localhost:3000"}/blog`,
  },
};

export default function BlogIndexPage() {
  const articles = visibleArticles();

  return (
    <section className="container mx-auto max-w-3xl px-4 py-8 sm:px-6 md:py-12">
      <h1 className="text-fluid-4xl font-bold tracking-tight">Blog</h1>
      <p className="mt-3 text-fluid-lg text-muted-foreground">
        Practical articles for learners and experts.
      </p>
      {articles.length === 0 ? (
        <p className="mt-10 text-muted-foreground">No articles yet.</p>
      ) : (
        <ul className="mt-8 space-y-4">
          {articles.map((article) => (
            <li key={article.slug}>
              <Link
                href={`/blog/${article.slug}`}
                className="block space-y-2 rounded-2xl border border-border bg-card p-5 shadow-elevation-1 transition-all hover:-translate-y-0.5 hover:shadow-elevation-2"
              >
                <h2 className="text-fluid-xl font-semibold leading-snug">
                  {article.title}
                </h2>
                <p className="text-muted-foreground">{article.description}</p>
                <ArticleMeta article={article} />
              </Link>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
