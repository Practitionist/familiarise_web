import type { MetadataRoute } from "next";

import { blogSitemap } from "@/lib/blog/seo";

// Separate from the main sitemap, which runs per request where content/ is absent.
export const dynamic = "force-static";

export default function sitemap(): MetadataRoute.Sitemap {
  return blogSitemap();
}
