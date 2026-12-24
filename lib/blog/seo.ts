import type { MetadataRoute, Metadata } from "next";

import { getAuthor } from "./authors";
import { publishedArticles, type Article, type BlogDirs } from "./loader";

const baseUrl = () =>
  process.env.NEXT_PUBLIC_APP_URL ?? "http://localhost:3000";

export const NO_INDEX = { index: false, follow: false } as const;

/** Search engines are kept out until the first article is published. */
export function blogRobots(dirs?: BlogDirs): Metadata["robots"] {
  return publishedArticles(dirs).length > 0 ? undefined : NO_INDEX;
}

export function articleMetadata(article: Article, dirs?: BlogDirs): Metadata {
  const url = `${baseUrl()}/blog/${article.slug}`;
  const robots = article.draft ? NO_INDEX : blogRobots(dirs);
  return {
    title: `${article.title} | Familiarise Blog`,
    description: article.description,
    alternates: { canonical: url },
    openGraph: {
      type: "article",
      url,
      title: article.title,
      description: article.description,
      publishedTime: article.date,
      modifiedTime: article.updated ?? article.date,
      ...(article.cover ? { images: [article.cover.src] } : {}),
    },
    ...(robots ? { robots } : {}),
  };
}

/** `<` is escaped so that article text cannot close the script element. */
export function articleJsonLd(article: Article): string {
  const author = getAuthor(article.author);
  return JSON.stringify({
    "@context": "https://schema.org",
    "@type": "BlogPosting",
    headline: article.title,
    description: article.description,
    datePublished: article.date,
    dateModified: article.updated ?? article.date,
    author: {
      "@type": author.expertProfileId ? "Person" : "Organization",
      name: author.name,
    },
    mainEntityOfPage: `${baseUrl()}/blog/${article.slug}`,
    ...(article.cover ? { image: `${baseUrl()}${article.cover.src}` } : {}),
  }).replace(/</g, "\\u003c");
}

export function blogSitemap(dirs?: BlogDirs): MetadataRoute.Sitemap {
  const articles = publishedArticles(dirs);
  if (articles.length === 0) return [];
  return [
    { url: `${baseUrl()}/blog`, changeFrequency: "weekly", priority: 0.6 },
    ...articles.map((article) => ({
      url: `${baseUrl()}/blog/${article.slug}`,
      lastModified: article.updated ?? article.date,
      changeFrequency: "monthly" as const,
      priority: 0.5,
    })),
  ];
}
