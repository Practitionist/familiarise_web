/**
 * The review reminder is one registry job on the hourly ticker, inside the
 * coverage check, and its window is 5 to 30 days after the first open.
 */
import fs from "node:fs";
import path from "node:path";
import { checkJobCoverage, registrySlugs } from "@/lib/cron/job-coverage";
import { TARGETS, TARGET_EVERY_MINUTES } from "@/lib/cron/schedule";
import {
  REVIEW_REMINDER_MAX_DAYS,
  REVIEW_REMINDER_MIN_DAYS,
} from "@/lib/digital-products/constants";

const JOB = "remind-product-reviews";
const registry = fs.readFileSync(
  path.join(__dirname, "..", "..", "lib/cron/cleanup-registry.ts"),
  "utf8",
);

it("is registered once, scheduled hourly and covered", () => {
  const slugs = registrySlugs(registry);
  expect(slugs.filter((slug) => slug === JOB)).toHaveLength(1);
  expect(TARGETS.filter((target) => target === JOB)).toHaveLength(1);
  expect(TARGET_EVERY_MINUTES[JOB]).toBe(60);
  expect(checkJobCoverage({ registrySlugs: slugs })).toEqual([]);
});

it("reminds between 5 and 30 days after the first open", () => {
  expect([REVIEW_REMINDER_MIN_DAYS, REVIEW_REMINDER_MAX_DAYS]).toEqual([5, 30]);
});
