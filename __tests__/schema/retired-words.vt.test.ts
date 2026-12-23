/**
 * @vitest-environment node
 *
 * One name per concept: an expert, a learner and a mentorship. The retired words
 * may stand only where ALLOWED says why, and an entry that matches nothing fails.
 */

import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { expect, it } from "vitest";

const ROOT = join(__dirname, "../..");
const git = (...args: string[]) =>
  execFileSync("git", args, { cwd: ROOT, maxBuffer: 1 << 28 }).toString();

/** "Subscription" is still right for billing, newsletters and webhooks, so only the old plan's shapes are retired. */
const RETIRED =
  "consultant|consultee|subscriptionplan|/subscriptions?/\\[|(plans|bookings)/subscriptions?";

const ALLOWED: { file: RegExp; line: RegExp; why: string }[] = [
  {
    file: /^app\/support\/_data\/support-content\.ts$/,
    line: /"consultant"/,
    why: "a search synonym people still type",
  },
  {
    file: /^lib\/payments\/payouts\/holder-name-match\.ts$/,
    line: /"CONSULTANTS"/,
    why: "a word in company names on bank accounts",
  },
  {
    file: /^prisma\/seedFiles\/utils\.ts$/,
    line: / Consultant"/,
    why: "job titles of seeded people",
  },
  {
    file: /^\.github\/workflows\/load-/,
    line: /CONSULTANT|CONSULTEE|consultant_id/,
    why: "names of repository secrets and variables",
  },
];

const SCANNED = [
  ".",
  ":(exclude)docs",
  ":(exclude)design",
  ":(exclude)prisma/migrations",
  ":(exclude)__tests__/schema",
  ":(exclude)*.snap",
];

it("no retired word stands outside the allowed list", () => {
  const used = new Set<number>();
  const allowed = (file: string, line: string) => {
    const i = ALLOWED.findIndex((a) => a.file.test(file) && a.line.test(line));
    if (i >= 0) used.add(i);
    return i >= 0;
  };

  const lines = git("grep", "-nIiE", RETIRED, "--", ...SCANNED)
    .split("\n")
    .filter(Boolean)
    .filter((hit) => {
      const [file = "", , ...text] = hit.split(":");
      return !allowed(file, text.join(":"));
    });
  const paths = git("ls-files", "--", ...SCANNED)
    .split("\n")
    .filter((path) => new RegExp(RETIRED, "i").test(path));

  expect([...paths, ...lines].slice(0, 40)).toEqual([]);
  expect(ALLOWED.filter((_, i) => !used.has(i)).map((a) => a.why)).toEqual([]);
});
