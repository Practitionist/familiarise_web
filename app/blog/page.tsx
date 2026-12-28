import type { Metadata } from "next";

import { BlogHome } from "@/components/blog/BlogHome";
import { PALETTES } from "@/components/marketing/palettes";
import { Shell } from "@/components/marketing/Shell";
import { visibleArticles } from "@/lib/blog/loader";

export const metadata: Metadata = {
  title: "Blog | Familiarise",
  description:
    "Practical articles for learners and experts on sessions, pricing, technology, business and finance.",
  alternates: {
    canonical: `${process.env.NEXT_PUBLIC_APP_URL ?? "http://localhost:3000"}/blog`,
  },
};

export default function BlogIndexPage() {
  return (
    <Shell palette={PALETTES.cobalt}>
      <BlogHome articles={visibleArticles()} />
    </Shell>
  );
}
