/**
 * Public help-center content for `/support`, shipped with the app bundle. Articles are generated
 * from content/help/; money answers there follow /refund.
 */

import { CASE_TOPICS, type CaseTopic } from "@/lib/support/case-topic";
import type { ArticleLink } from "@/types/support-case";

import { generatedHelpArticles } from "./help-articles.generated";
import { supportCategories, type SupportCategory } from "./support-categories";

export interface SupportSection {
  heading: string;
  paragraphs: string[];
  list?: string[];
}

export interface SupportArticle {
  slug: string;
  category: string;
  title: string;
  excerpt: string;
  updated: string;
  /** Value from INQUIRY_CATEGORIES (app/(pages)/constants.ts) for escalation. */
  contactCategory: string;
  /** `category/slug` pairs rendered as "Related articles". */
  related: string[];
  sections: SupportSection[];
}

/**
 * #1527 — which Help Center categories each dashboard audience draws its
 * suggested articles from. Learners never get the expert or organisation
 * topics.
 */
export type HelpCenterAudience = "learner" | "expert";

export const HELP_CENTER_AUDIENCE_CATEGORIES: Record<
  HelpCenterAudience,
  readonly string[]
> = {
  learner: [
    "getting-started",
    "booking",
    "payments",
    "video",
    "recordings",
    "help",
  ],
  expert: [
    "getting-started",
    "experts",
    "booking",
    "video",
    "recordings",
    "help",
  ],
};

export const supportArticles: SupportArticle[] = generatedHelpArticles;

// ─── Helpers ──────────────────────────────────────────────────────────────

export function getCategory(slug: string): SupportCategory | undefined {
  return supportCategories.find((c) => c.slug === slug);
}

export function getArticle(
  category: string,
  slug: string,
): SupportArticle | undefined {
  return supportArticles.find(
    (a) => a.category === category && a.slug === slug,
  );
}

export function articlesForCategory(category: string): SupportArticle[] {
  return supportArticles.filter((a) => a.category === category);
}

export function articleUrl(article: Pick<SupportArticle, "category" | "slug">) {
  return `/support/${article.category}/${article.slug}`;
}

/** Resolve `category/slug` related links, dropping stale entries silently. */
export function relatedArticles(article: SupportArticle): SupportArticle[] {
  const out: SupportArticle[] = [];
  for (const ref of article.related) {
    const [category, ...rest] = ref.split("/");
    const found = getArticle(category, rest.join("/"));
    if (found) out.push(found);
  }
  return out;
}

/** Synonym expansion so user language matches article language. */
const SYNONYMS: Record<string, string[]> = {
  refund: ["cancel", "cancellation", "money back", "reimburse"],
  cancel: ["refund", "cancellation"],
  upi: ["payment", "pay", "razorpay"],
  card: ["payment", "pay", "stripe"],
  payment: ["pay", "upi", "card", "razorpay", "stripe", "billing"],
  password: ["sign in", "login", "forgot"],
  login: ["sign in", "password"],
  sso: ["single sign-on", "saml", "oidc", "work email"],
  video: ["call", "meeting", "join", "camera", "mic"],
  recording: ["replay", "video", "record"],
  payout: ["earning", "bank", "tds", "money"],
  invoice: ["gst", "bill", "receipt", "credit note"],
  gst: ["invoice", "tax", "cgst", "sgst", "igst"],
  referral: ["credit", "discount", "coupon"],
  slot: ["time", "schedule", "availability", "calendar"],
  timezone: ["time zone", "time", "ist"],
  reschedule: ["postpone", "move", "change time"],
  notification: ["email", "alert", "remind", "push"],
  ticket: ["support", "help", "complaint", "contact", "request"],
  dispute: ["report a problem", "complaint", "chargeback"],
  complaint: ["report a problem", "request"],
  chat: ["message"],
  message: ["chat"],
  expert: ["consultant", "mentor", "coach"],
  organisation: ["organization", "org", "company", "enterprise", "team"],
  organization: ["organisation", "org", "company", "enterprise", "team"],
};

const MONTHS = [
  "January",
  "February",
  "March",
  "April",
  "May",
  "June",
  "July",
  "August",
  "September",
  "October",
  "November",
  "December",
];

/** A guide's "December 2026" as `2026-12`, for the structured data and the sitemap. */
export function updatedMonth({ updated }: Pick<SupportArticle, "updated">) {
  const [month, year] = updated.split(" ");
  return `${year}-${String(MONTHS.indexOf(month) + 1).padStart(2, "0")}`;
}

/** The id a guide section's heading carries, which "On this page" links to. */
export function sectionId(heading: string): string {
  return heading
    .toLowerCase()
    .replace(/[^a-z0-9\s-]/g, "")
    .trim()
    .replace(/\s+/g, "-");
}

function normalize(text: string): string {
  return text
    .toLowerCase()
    .replace(/[-_/]+/g, " ")
    .replace(/[^a-z0-9\s+]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

/** Filler words that match everywhere and add no signal. */
const STOPWORDS = new Set([
  "a",
  "an",
  "and",
  "are",
  "do",
  "does",
  "for",
  "how",
  "i",
  "is",
  "my",
  "of",
  "the",
  "to",
  "what",
  "why",
]);

function queryWords(query: string): string[] {
  return normalize(query).split(" ").filter(Boolean);
}

function expandQuery(query: string): string[] {
  const base = normalize(query);
  if (!base) return [];
  const terms = new Set<string>([base]);
  const words = new Set(queryWords(query));
  // Plural tolerance for synonym keys ("invoices" still fires the "invoice"
  // synonyms). Strips one trailing "s" only, so "discard" never fires "card".
  const singular = (w: string) => w.replace(/s$/, "");
  for (const [key, alts] of Object.entries(SYNONYMS)) {
    // Single-word keys match whole query words only ("card" must not fire on
    // "discard"); multi-word keys match as phrases.
    const hit = key.includes(" ")
      ? base.includes(key)
      : words.has(key) ||
        [...words].some((w) => w !== key && singular(w) === key);
    if (hit) {
      for (const alt of alts) terms.add(normalize(alt));
    }
  }
  // Also match significant individual words for multi-word queries.
  for (const word of words) {
    if (word.length > 2 && !STOPWORDS.has(word)) terms.add(word);
  }
  return [...terms];
}

function escapeRegExp(term: string): string {
  return term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Whole-word/phrase match with a light plural tolerance ("refund" matches
 * "refunds"), so user language meets article language without substring
 * false positives.
 */
function hasTerm(haystack: string, term: string): boolean {
  const words = term.split(" ").filter(Boolean);
  if (words.length === 0) return false;
  const body = words.slice(0, -1).map(escapeRegExp).join("\\s+");
  const last = escapeRegExp(words[words.length - 1]);
  const pattern =
    words.length === 1
      ? `\\b${last}(?:es|s)?\\b`
      : `\\b${body}\\s+${last}(?:es|s)?\\b`;
  return new RegExp(pattern).test(haystack);
}

/**
 * Ranked in-memory search over the article corpus. Title matches outrank
 * excerpts, which outrank body text — mirroring the dashboard HelpPanel
 * model but across the full public corpus with word-boundary matching.
 */
export function searchSupport(query: string): SupportArticle[] {
  const q = normalize(query);
  if (!q) return [];
  const terms = expandQuery(q);
  const scored: { article: SupportArticle; score: number }[] = [];

  for (const article of supportArticles) {
    let score = 0;
    const title = normalize(article.title);
    const excerpt = normalize(article.excerpt);
    const categoryTitle = normalize(getCategory(article.category)?.title ?? "");
    const body = normalize(
      article.sections
        .map(
          (s) =>
            `${s.heading} ${s.paragraphs.join(" ")} ${(s.list ?? []).join(" ")}`,
        )
        .join(" "),
    );

    for (const term of terms) {
      if (!term) continue;
      if (hasTerm(title, term)) score += 3;
      if (hasTerm(excerpt, term)) score += 2;
      if (hasTerm(categoryTitle, term)) score += 1;
      if (hasTerm(body, term)) score += 1;
    }
    if (score > 0) scored.push({ article, score });
  }

  return scored
    .sort(
      (a, b) =>
        b.score - a.score || a.article.title.localeCompare(b.article.title),
    )
    .map((s) => s.article);
}

/** Markdown rendering of an article for the "Copy for LLM" button. */
export function articleToMarkdown(article: SupportArticle): string {
  const lines: string[] = [`# ${article.title}`, "", article.excerpt, ""];
  for (const section of article.sections) {
    lines.push(`## ${section.heading}`, "");
    for (const p of section.paragraphs) lines.push(p, "");
    if (section.list) {
      for (const item of section.list) lines.push(`- ${item}`);
      lines.push("");
    }
  }
  lines.push(
    `Source: Familiarise Help Center (${articleUrl(article)})`,
    "Policies: /refund, /pricing, /privacy, /terms",
  );
  return lines.join("\n");
}

/** The categories, with their articles, one dashboard audience sees (#1527). */
export function helpCenterFor(
  audience: HelpCenterAudience,
): { category: SupportCategory; articles: SupportArticle[] }[] {
  return HELP_CENTER_AUDIENCE_CATEGORIES[audience].flatMap((slug) => {
    const category = getCategory(slug);
    return category ? [{ category, articles: articlesForCategory(slug) }] : [];
  });
}

/** `category/slug` refs, most-asked first, for each dashboard audience (#1527). */
const SUGGESTED_ARTICLES: Record<HelpCenterAudience, readonly string[]> = {
  learner: [
    "booking/reschedule",
    "booking/cancel-and-no-show",
    "payments/refunds-explained",
    "video/how-to-join",
    "help/tickets-and-contact",
  ],
  expert: [
    "experts/booking-requests",
    "experts/payouts",
    "experts/create-offerings",
    "experts/availability-and-pricing",
    "help/tickets-and-contact",
  ],
};

/**
 * The Support requests page's suggested articles (#1527): drawn only from the
 * audience's own Help Center categories, so a learner never gets an expert
 * article.
 */
export function suggestedArticlesFor(
  audience: HelpCenterAudience,
): SupportArticle[] {
  const pool = helpCenterFor(audience).flatMap(({ articles }) => articles);
  return SUGGESTED_ARTICLES[audience].flatMap((ref) =>
    pool.filter((a) => `${a.category}/${a.slug}` === ref),
  );
}

/**
 * #1527 — three Help Center answers per support-case topic, for the case
 * composer's suggestions and the user's request page. `category/slug`
 * refs, most relevant first.
 */
const TOPIC_ARTICLES: Record<CaseTopic, readonly string[]> = {
  payments: [
    "payments/payment-methods-and-failures",
    "payments/deducted-but-unconfirmed",
    "payments/gst-invoices",
  ],
  cancellation: [
    "booking/cancel-and-no-show",
    "payments/refunds-explained",
    "booking/reschedule",
  ],
  scheduling: [
    "booking/reschedule",
    "booking/timezones",
    "booking/picking-slots",
  ],
  removal: ["booking/cancel-and-no-show", "payments/refunds-explained"],
  privacy: [
    "help/privacy-cookies-safety",
    "getting-started/age-consent-delete-data",
    "help/tickets-and-contact",
  ],
  session: [
    "booking/cancel-and-no-show",
    "video/dropped-call",
    "experts/reviews-feedback",
  ],
  technical: ["video/join-errors", "video/how-to-join", "help/browser-support"],
  recordings: [
    "recordings/finding-recordings",
    "recordings/recording-expiry",
    "video/recording-consent",
  ],
  documents: [
    "recordings/uploading-documents",
    "recordings/class-materials",
    "experts/document-reviews",
  ],
  account: [
    "getting-started/sign-in-and-password",
    "getting-started/how-to-sign-up",
    "getting-started/age-consent-delete-data",
  ],
  organisation: [
    "organizations/org-support-retention",
    "organizations/wallet-invoice-billing",
    "organizations/members-roles",
  ],
  general: [
    "help/tickets-and-contact",
    "getting-started/how-to-sign-up",
    "help/report-a-problem",
  ],
  other: [
    "help/report-a-problem",
    "help/tickets-and-contact",
    "help/how-we-review-messages",
  ],
};

/** Every topic's article links; small enough to hand to a client whole. */
export function articleLinksByTopic(): Record<CaseTopic, ArticleLink[]> {
  const links = {} as Record<CaseTopic, ArticleLink[]>;
  for (const topic of CASE_TOPICS) {
    links[topic] = TOPIC_ARTICLES[topic].flatMap((ref) => {
      const [category, slug] = ref.split("/");
      const article = getArticle(category, slug);
      return article
        ? [{ title: article.title, href: articleUrl(article) }]
        : [];
    });
  }
  return links;
}

/** #1527 — every Help Center article as a link, for the composer's search. */
export function helpCenterArticleLinks(): ArticleLink[] {
  return supportArticles.map((a) => ({ title: a.title, href: articleUrl(a) }));
}
