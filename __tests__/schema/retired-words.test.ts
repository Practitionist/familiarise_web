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
    line: / Consultant\b/,
    why: "job titles of seeded people",
  },
  {
    file: /^\.github\/workflows\/load-/,
    line: /LOAD_GATE_\w*CONSULT|consultant_id/,
    why: "names of repository secrets and variables, and a workflow input",
  },
  {
    file: /^(app\/meetings|lib\/meetings|__tests__\/stream)\//,
    line: /consultantUserId/,
    why: "a key in the custom data of calls Stream already holds",
  },
  {
    file: /^lib\/payments\/payouts\/reverse-penny-drop\.ts$/,
    line: /consultant_payout_account_rpd/,
    why: "a note on objects Razorpay already holds",
  },
  {
    file: /^(lib\/payments\/payouts\/payout-service|__tests__\/.*)\.ts$/,
    line: /consultantPayout:/,
    why: "the stored key that stops a payout email from sending twice",
  },
  {
    file: /^(app\/api\/organizations|__tests__\/enterprise)\/.*rate-card/,
    line: /consultantBps/,
    why: "a key in append-only audit rows",
  },
  {
    file: /^__tests__\//,
    line: /consult(ant|ee)s?\??\)?(\\b)?\/i|queryByText\(\/consultant|"Consult(ant|ee)"|"CONSULTANT"|never says Consultant/,
    why: "a test that the word is gone from a screen or refused by a route",
  },
  {
    file: /^(__tests__\/(db|referrals)|prompts\/stream-chat-video-tests)\//,
    line: /occurrence_confirmed_requires_consultant_chk|consultant_fee_waiver_/,
    why: "a name in the frozen SQL, before the migration that renames it",
  },
  {
    file: /^\.claude\/skills\/(notifications\/(SKILL|references\/learner-role-sync)|schema\/references\/live-data-playbook)\.md$/,
    line: /consult(ant|ee)/i,
    why: "guides that explain the stored old value",
  },
  {
    file: /^\.claude\/skills\/finance\/references\/razorpay\/references\/not-used-here\//,
    line: /SubscriptionPlan/,
    why: "Razorpay's own subscriptions",
  },
  {
    file: /^scripts\/ci\/docs-baseline\.json$/,
    line: /^\s*"docs\/[^"]+ \| (missing-path|broken-link) \| /,
    why: "a file that is gone, which an old page still names",
  },
];

const SCANNED = [
  ".",
  ":(exclude)docs",
  ":(exclude)design",
  ":(exclude)prisma/migrations",
  ":(exclude)prisma/sql",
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
