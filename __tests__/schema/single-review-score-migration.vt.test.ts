/**
 * @vitest-environment node
 */

/**
 * The score columns' CHECKs are added NOT VALID beside the columns and
 * validated in a later folder, so no populated table is scanned while its
 * ACCESS EXCLUSIVE lock is held; the CONCURRENTLY index comes after both.
 */
import { expect, it } from "vitest";
import { readdirSync, readFileSync } from "fs";
import { join } from "path";

const DIR = join(__dirname, "../../prisma/migrations");
const CHECKS = [
  "expert_profile_published_rating_range",
  "expert_profile_rated_reviewer_count_nonnegative",
  "webinar_plan_published_rating_range",
  "webinar_plan_rated_reviewer_count_nonnegative",
  "class_plan_published_rating_range",
  "class_plan_rated_reviewer_count_nonnegative",
];

const folders = readdirSync(DIR).filter((f) =>
  /_(single_review_score|single_review_score_validate|expert_published_rating_index)$/.test(
    f,
  ),
);
const sql = (suffix: string) => {
  const folder = folders.find((f) => f.endsWith(suffix));
  if (!folder) throw new Error(`no migration folder ending ${suffix}`);
  return readFileSync(join(DIR, folder, "migration.sql"), "utf8");
};

it("orders the folders expand, validate, index", () => {
  expect(folders.map((f) => f.replace(/^\d+_/, ""))).toEqual([
    "single_review_score",
    "single_review_score_validate",
    "expert_published_rating_index",
  ]);
});

it.each(CHECKS)(
  "adds %s NOT VALID and validates it in the next folder",
  (name) => {
    const expand = sql("_single_review_score");
    expect(expand).toMatch(
      new RegExp(`ADD CONSTRAINT "${name}"\\s+CHECK \\([^;]*?\\) NOT VALID`),
    );
    expect(expand).not.toMatch(/VALIDATE CONSTRAINT/);
    expect(sql("_single_review_score_validate")).toMatch(
      new RegExp(`VALIDATE CONSTRAINT "${name}"`),
    );
  },
);
