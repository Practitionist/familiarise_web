/**
 * @vitest-environment node
 */

/**
 * Every exported handler under app/api reaches a guard, or is on UNGUARDED with
 * the reason it needs none. The middleware only sees that a cookie is
 * there, so a handler with no guard of its own is open to everyone. This finds
 * a missing guard, not a wrong one: what each guard admits has its own suites.
 */

import path from "node:path";

import { expect, it } from "vitest";

import {
  filesUnder,
  moduleOf,
  namesReachedFrom,
  repoPath,
} from "../fixtures/source-walk";

const METHODS = /^(GET|HEAD|POST|PUT|PATCH|DELETE|OPTIONS)$/;

const GUARDS = [
  "requireApiAuth",
  "requireApiSession",
  "requireBackofficeSurface",
  "requireOrgAccess",
  "withOpsAction",
  // The scheduler's secret.
  "CRON_SECRET",
  // Signed links.
  "verifyCalendarToken",
  "verifyConfirmToken",
  "verifyEmailUnsubscribeToken",
  "verifyExternalEmailToken",
  "verifyUnsubscribeToken",
  // Vendor signatures.
  "RESEND_WEBHOOK_SECRET",
  "isValidStreamSignatureFormat",
  "verifyRazorpaySignature",
];

/** `getSession` alone is an optional read; it guards only where its absence is refused. */
const REFUSALS = ["401", "'UNAUTHORIZED'"];

const REFERENCE = "Reference list anyone may read.";
const PUBLIC_PAGE =
  "Feeds a public page; an optional session only adds the caller's own view.";
const RETIRED = "Answers 405 and does nothing.";
const NOT_FOUND = "Answers 404 and does nothing.";
const PROBE = "Uptime probe; names no person.";
const LINK_PAGE = "Shows the page behind an emailed link; its POST acts.";
const SIGN_IN = "Part of signing in, so there is no session yet.";
const FORM = "A public form, limited by address.";
const OPEN_HOURS = "Published opening hours, without the owner's user id.";

const UNGUARDED: Record<string, string> = {
  "GET /api/[...notFound]": NOT_FOUND,
  "POST /api/[...notFound]": NOT_FOUND,
  "PUT /api/[...notFound]": NOT_FOUND,
  "PATCH /api/[...notFound]": NOT_FOUND,
  "DELETE /api/[...notFound]": NOT_FOUND,
  "OPTIONS /api/[...notFound]": NOT_FOUND,
  "GET /api/announcements": "The site-wide banner, shown signed out too.",
  "GET /api/auth/[...all]": SIGN_IN,
  "POST /api/auth/[...all]": SIGN_IN,
  "GET /api/auth/clear-stale-session": SIGN_IN,
  "GET /api/auth/sso/domain-check": SIGN_IN,
  "POST /api/contact": FORM,
  "GET /api/dev/mock-webhook": "Refused outside development.",
  "POST /api/dev/mock-webhook": "Refused outside development.",
  "GET /api/digital-products/[productId]/reviews": PUBLIC_PAGE,
  "GET /api/health": PROBE,
  "GET /api/health/live": PROBE,
  "GET /api/invitations/preview":
    "The random token in the invitation link is the key.",
  "POST /api/newsletter": FORM,
  "GET /api/newsletter/unsubscribe": LINK_PAGE,
  "POST /api/organizations/[orgId]/members": RETIRED,
  "GET /api/organizations/[orgId]/members/bulk": RETIRED,
  "POST /api/organizations/[orgId]/members/bulk": RETIRED,
  "PUT /api/organizations/[orgId]/members/bulk": RETIRED,
  "PATCH /api/organizations/[orgId]/members/bulk": RETIRED,
  "DELETE /api/organizations/[orgId]/members/bulk": RETIRED,
  "GET /api/organizations/public": PUBLIC_PAGE,
  "GET /api/payments/[paymentId]/recover":
    "Checks the session's platform role itself and answers 403.",
  "GET /api/perf/probe-bare": PROBE,
  "GET /api/plans/classes": PUBLIC_PAGE,
  "GET /api/plans/classes/[classPlanId]": PUBLIC_PAGE,
  "PUT /api/plans/classes/[classPlanId]": RETIRED,
  "DELETE /api/plans/classes/[classPlanId]": RETIRED,
  "GET /api/plans/consultations": PUBLIC_PAGE,
  "GET /api/plans/consultations/[consultationPlanId]": PUBLIC_PAGE,
  "GET /api/plans/mentorships": PUBLIC_PAGE,
  "GET /api/plans/mentorships/[mentorshipPlanId]": PUBLIC_PAGE,
  "GET /api/plans/webinars": PUBLIC_PAGE,
  "GET /api/plans/webinars/[webinarPlanId]": PUBLIC_PAGE,
  "PUT /api/plans/webinars/[webinarPlanId]": RETIRED,
  "DELETE /api/plans/webinars/[webinarPlanId]": RETIRED,
  "GET /api/profiles/expert": PUBLIC_PAGE,
  "GET /api/programs/stats": PUBLIC_PAGE,
  "GET /api/referrals/code/check/[code]":
    "Checks a referral code before sign-up, limited by address.",
  "GET /api/scheduling/availability-with-allocation/[expertId]": PUBLIC_PAGE,
  "GET /api/scheduling/availability/custom/[id]": OPEN_HOURS,
  "GET /api/scheduling/availability/weekly": OPEN_HOURS,
  "GET /api/scheduling/availability/weekly/[id]": OPEN_HOURS,
  "HEAD /api/stream/webhooks": "Answers Stream's reachability check.",
  "GET /api/support/external-verify": LINK_PAGE,
  "GET /api/topics": REFERENCE,
  "GET /api/user/content/domains": REFERENCE,
  "GET /api/user/content/subdomains": REFERENCE,
  "GET /api/user/content/tags": REFERENCE,
  "GET /api/user/content/topics": REFERENCE,
  "GET /api/user/experts": PUBLIC_PAGE,
  "GET /api/user/experts/[id]": PUBLIC_PAGE,
  "GET /api/user/experts/meta": PUBLIC_PAGE,
  "GET /api/user/pending-invites": "Signed out, it answers an empty list.",
  "GET /api/user/reviews": PUBLIC_PAGE,
  "GET /api/user/reviews/[id]": PUBLIC_PAGE,
};

const isGuarded = (names: Set<string>) =>
  GUARDS.some((name) => names.has(name)) ||
  (names.has("getSession") && REFUSALS.some((name) => names.has(name)));

// What the auth helpers call inside themselves says nothing about the route.
const isSkipped = (file: string) => /^lib\/auth[-/.]/.test(file);

/** Nearest files first: most handlers name their guard themselves. */
const reachesGuard = (file: string, method: string) =>
  [0, 1, 2].some((maxHops) =>
    isGuarded(namesReachedFrom(file, method, { maxHops, isSkipped })),
  );

it("every API handler reaches a guard or says why it needs none", () => {
  const handlers = filesUnder(
    "app/api",
    (file) => path.basename(file) === "route.ts",
  ).flatMap((file) => {
    const route = repoPath(path.dirname(file)).replace(/^app/, "");
    return [...moduleOf(file).exports.keys()]
      .filter((name) => METHODS.test(name))
      .map((method) => ({ key: `${method} ${route}`, file, method }));
  });
  expect(handlers.length).toBeGreaterThan(700);

  const open = handlers
    .filter(({ file, method }) => !reachesGuard(file, method))
    .map(({ key }) => key);
  expect(
    open.filter((key) => !(key in UNGUARDED)),
    "No guard found. Add one (docs/authorization/README.md), or list the handler in UNGUARDED with the reason it needs none.",
  ).toEqual([]);
  // A stale entry would exempt whatever is written at that address next.
  expect(Object.keys(UNGUARDED).filter((key) => !open.includes(key))).toEqual(
    [],
  );
}, 60_000);
