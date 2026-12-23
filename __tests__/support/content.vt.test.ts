/**
 * @vitest-environment node
 *
 * Guards the public `/support` content model: categories resolve, slugs are
 * unique, related links point at real articles, and escalation categories
 * stay in sync with the contact form's INQUIRY_CATEGORIES.
 */
import { describe, expect, it } from "vitest";
import { INQUIRY_CATEGORIES } from "@/app/(pages)/constants";
import {
  articleLinksByTopic,
  articleUrl,
  articlesForCategory,
  getArticle,
  getCategory,
  helpCenterFor,
  relatedArticles,
  suggestedArticlesFor,
  supportArticles,
} from "@/app/support/_data/support-content";
import { supportCategories } from "@/app/support/_data/support-categories";

describe("support content model", () => {
  it("has eight categories with unique slugs", () => {
    expect(supportCategories).toHaveLength(8);
    const slugs = supportCategories.map((c) => c.slug);
    expect(new Set(slugs).size).toBe(slugs.length);
  });

  it("resolves every article's category and keeps slugs unique per category", () => {
    const seen = new Set<string>();
    for (const article of supportArticles) {
      expect(getCategory(article.category)).toBeDefined();
      const key = `${article.category}/${article.slug}`;
      expect(seen.has(key)).toBe(false);
      seen.add(key);
      expect(getArticle(article.category, article.slug)).toEqual(article);
      expect(articlesForCategory(article.category)).toContain(article);
    }
    expect(supportArticles.length).toBeGreaterThanOrEqual(30);
  });

  it("gives every article a title, excerpt, and at least one section", () => {
    for (const article of supportArticles) {
      expect(article.title.length).toBeGreaterThan(0);
      expect(article.excerpt.length).toBeGreaterThan(0);
      expect(article.sections.length).toBeGreaterThanOrEqual(1);
      for (const section of article.sections) {
        expect(section.heading.length).toBeGreaterThan(0);
        expect(section.paragraphs.length).toBeGreaterThanOrEqual(1);
      }
      expect(articleUrl(article)).toBe(
        `/support/${article.category}/${article.slug}`,
      );
    }
  });

  it("resolves every related-article reference", () => {
    for (const article of supportArticles) {
      // Resolve each raw ref directly: relatedArticles() drops stale entries
      // silently, so only asserting on its output cannot catch a dead link.
      for (const ref of article.related) {
        const [category, ...rest] = ref.split("/");
        expect(getArticle(category, rest.join("/"))).toBeDefined();
      }
      expect(relatedArticles(article)).toHaveLength(article.related.length);
      for (const rel of relatedArticles(article)) {
        expect(supportArticles).toContain(rel);
      }
      // No self-links.
      expect(
        relatedArticles(article).some(
          (r) => r.category === article.category && r.slug === article.slug,
        ),
      ).toBe(false);
    }
  });

  it("uses only valid contact-form categories for escalation", () => {
    // Exclude the "" placeholder ("Select a category"): an article carrying it
    // would render the form un-categorised.
    const valid: Set<string> = new Set(
      INQUIRY_CATEGORIES.map((c) => c.value).filter(Boolean),
    );
    for (const article of supportArticles) {
      expect(valid.has(article.contactCategory)).toBe(true);
    }
  });

  it("registers the message-review and report-a-problem articles for both audiences", () => {
    for (const slug of ["how-we-review-messages", "report-a-problem"]) {
      const article = getArticle("help", slug);
      expect(article).toBeDefined();
      expect(articleUrl(article!)).toBe(`/support/help/${slug}`);
      for (const audience of ["learner", "expert"] as const) {
        const pool = helpCenterFor(audience).flatMap((c) => c.articles);
        expect(pool).toContain(article);
      }
    }
    expect(articleLinksByTopic().other.map((l) => l.href)).toContain(
      "/support/help/report-a-problem",
    );
  });

  it('uses "dispute" only for bank chargebacks', () => {
    const texts = supportArticles.flatMap((article) => [
      article.title,
      article.excerpt,
      ...article.sections.flatMap((s) => [
        s.heading,
        ...s.paragraphs,
        ...(s.list ?? []),
      ]),
    ]);
    const serviceDisputes = texts.filter(
      (text) => /disput/i.test(text) && !/chargeback/i.test(text),
    );
    expect(serviceDisputes).toEqual([]);
  });

  it("gives learners and experts their own help-centre topics (#1527)", () => {
    const slugs = (audience: "learner" | "expert") =>
      helpCenterFor(audience).map((c) => c.category.slug);
    // The consultee Help page used to serve the consultant FAQ.
    expect(slugs("learner")).not.toContain("experts");
    expect(slugs("learner")).not.toContain("organizations");
    expect(slugs("expert")).toContain("experts");
    for (const audience of ["learner", "expert"] as const) {
      for (const { articles } of helpCenterFor(audience)) {
        expect(articles.length).toBeGreaterThan(0);
      }
      // #1527 — Support requests suggests 3–5 of the audience's own articles.
      const suggested = suggestedArticlesFor(audience);
      expect(suggested.length).toBeGreaterThanOrEqual(3);
      expect(suggested.length).toBeLessThanOrEqual(5);
      for (const article of suggested) {
        expect(slugs(audience)).toContain(article.category);
      }
    }
    // The retired dashboard expert FAQ's still-true answers moved here.
    for (const slug of [
      "expert-profile",
      "create-offerings",
      "trial-sessions",
      "collaborations",
      "document-reviews",
    ]) {
      expect(getArticle("experts", slug)).toBeDefined();
    }
  });
});
