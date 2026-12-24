/**
 * @vitest-environment node
 */

/**
 * Every read of an expert's reviews either carries the public predicate, which
 * leaves out organisation-only plans' reviews, or sits in a file named here with
 * the reason it is not an expert-level public list. A new public reader fails
 * until it uses the predicate.
 */
import { expect, it } from "vitest";
import { readFileSync, readdirSync } from "node:fs";
import { join, relative } from "node:path";
import ts from "typescript";

const ROOT = process.cwd();
const PREDICATE = /\b(PUBLIC_REVIEW_WHERE|publicExpertReviewsWhere)\b/;
const READS = new Set([
  "findMany",
  "findFirst",
  "findFirstOrThrow",
  "findUnique",
  "findUniqueOrThrow",
  "groupBy",
  "aggregate",
  "count",
]);
/** The relation fields of the schema that hold ExpertReview rows. */
const RELATIONS = new Set(["reviews", "expertReviews"]);

const EXEMPT: Record<string, string> = {
  "app/api/report/route.ts": "a signed-in report of one known review",
  "app/api/user/reviews/route.ts": "the author's own review, before a write",
  "app/api/user/reviews/[id]/route.ts": "the author's own review, on delete",
  "app/api/user/reviews/[id]/reply/route.ts": "the reviewed expert's reply",
  "app/api/user/consultees/route.ts": "admin only",
  "app/api/user/consultees/[id]/route.ts": "the learner's own row, or an admin",
  "lib/backoffice/products-read.ts": "digital product reviews, staff only",
  "lib/compliance/erasure/account-removal.ts": "erasure",
  "lib/compliance/erasure/kept-records.ts": "erasure, digital product reviews",
  "lib/compliance/erasure/own-words.ts": "erasure",
  "lib/compliance/erasure/scrub-user.ts": "erasure",
  "lib/data/digital-product-library.ts": "the buyer's own product reviews",
  "lib/data/expert-reviews.ts":
    "the shared reader; its callers pass the filter",
  "lib/digital-products/review-notices.ts": "digital product reviews",
  "lib/moderation/review-context.ts": "staff moderation",
  "lib/moderation/review-takedown.ts": "staff moderation",
  "lib/moderation/side-effects.ts": "staff moderation",
  "lib/own-reviews.ts": "the learner's own reviews",
  "lib/reviews-engagement.ts": "filters payments; returns no review",
  "lib/reviews-inbox.ts": "the expert's own inbox",
  "lib/reviews-needs-reply.ts": "the expert's own inbox count",
  "lib/reviews.ts": "scoring and the author's own reviews",
  "lib/support/appeal-reversal.ts": "staff appeal decision",
};

function sources(dir: string): string[] {
  return readdirSync(join(ROOT, dir), { withFileTypes: true }).flatMap((e) => {
    const path = join(dir, e.name);
    if (e.isDirectory()) return sources(path);
    return /\.tsx?$/.test(e.name) ? [path] : [];
  });
}

/** The text of every review read in a source: a relation selection or an `expertReview` query. */
function reviewReads(path: string, text: string): string[] {
  const file = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true);
  const found: string[] = [];
  const visit = (node: ts.Node): void => {
    if (
      ts.isPropertyAssignment(node) &&
      RELATIONS.has(node.name.getText()) &&
      (node.initializer.kind === ts.SyntaxKind.TrueKeyword ||
        /\b(where|select|some|none|every|take)\s*:/.test(
          node.initializer.getText(),
        ))
    ) {
      found.push(node.getText());
    }
    if (
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      READS.has(node.expression.name.text) &&
      /\bexpertReview$/.test(node.expression.expression.getText())
    ) {
      found.push(node.getText());
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  return found;
}

const readers = ["app", "lib", "components"]
  .flatMap(sources)
  .flatMap((path) => {
    const text = readFileSync(join(ROOT, path), "utf8");
    if (!/\bexpertReviews?\b|\breviews\s*:/.test(text)) return [];
    const reads = reviewReads(path, text);
    return reads.length
      ? [{ path: relative(ROOT, join(ROOT, path)), reads }]
      : [];
  });

it("no public reader selects an expert's reviews without the public predicate", () => {
  const unguarded = readers
    .filter(({ path }) => !(path in EXEMPT))
    .flatMap(({ path, reads }) =>
      reads.filter((r) => !PREDICATE.test(r)).map((r) => `${path}: ${r}`),
    );
  expect(unguarded).toEqual([]);
});

it("every exemption still names a file that reads reviews", () => {
  const paths = new Set(readers.map((r) => r.path));
  expect(Object.keys(EXEMPT).filter((path) => !paths.has(path))).toEqual([]);
});

it("recognises a relation selection, a bare relation and a query", () => {
  const source = `
    a({ select: { reviews: { where: { deletedAt: null } } } });
    b({ include: { expertReviews: true } });
    tx.expertReview.findMany({ where: {} });
    const props = { reviews: rows };`;
  expect(reviewReads("x.ts", source)).toHaveLength(3);
});
