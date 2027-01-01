import type { MetadataRoute } from "next";

const BASE_URL = process.env.NEXT_PUBLIC_APP_URL ?? "http://localhost:3000";

// Auth and onboarding pages carry `noindex`, which a crawler sees only on a page it may fetch.
export default function robots(): MetadataRoute.Robots {
  return {
    rules: {
      userAgent: "*",
      allow: "/",
      disallow: [
        "/api/",
        "/dashboard",
        "/checkout/",
        "/settings/",
        "/meetings/",
        "/files/",
        "/organizations/invite/",
      ],
    },
    sitemap: [`${BASE_URL}/sitemap.xml`, `${BASE_URL}/blog/sitemap.xml`],
  };
}
