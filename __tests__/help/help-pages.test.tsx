// @vitest-environment node
import { existsSync } from "node:fs";

import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

import SupportArticlePage from "@/app/support/[category]/[slug]/page";
import { supportArticles } from "@/app/support/_data/support-content";
import { metadata as notFoundMetadata } from "@/app/support/not-found";

vi.mock("@/components/marketing/font", () => ({
  hanken: { variable: "" },
}));
vi.mock("@/lib/auth-client", () => ({
  useSession: () => ({ data: null }),
}));
vi.mock("next/navigation", () => ({
  usePathname: () => "/support",
  notFound: () => {
    throw new Error("NEXT_NOT_FOUND");
  },
}));
vi.mock("@/app/support/_components/ArticleActions", () => ({
  ArticleActions: () => null,
}));

const page = (category: string, slug: string) =>
  SupportArticlePage({ params: Promise.resolve({ category, slug }) });

describe("help article page", () => {
  it("styles headings and lists", async () => {
    const article = supportArticles.find((a) => a.sections.some((s) => s.list));
    if (!article) throw new Error("no article has a list");
    const html = renderToStaticMarkup(
      await page(article.category, article.slug),
    );
    expect(html).toMatch(/<h2 class="font-headline /);
    expect(html).toContain(
      '<ul class="list-disc space-y-2 pl-6 marker:text-page-deep">',
    );
  });

  it("calls notFound for an unknown article and exports no robots value of its own", async () => {
    await expect(page("booking", "no-such-article")).rejects.toThrow(
      "NEXT_NOT_FOUND",
    );
    expect(notFoundMetadata.robots).toBeNull();
  });

  // A loading boundary above the page sends 200 before `notFound()` runs.
  it.each([
    "app/loading.tsx",
    "app/support/loading.tsx",
    "app/support/[category]/loading.tsx",
    "app/support/[category]/[slug]/loading.tsx",
  ])("has no %s", (file) => {
    expect(existsSync(file)).toBe(false);
  });
});
