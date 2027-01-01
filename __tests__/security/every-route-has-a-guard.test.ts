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

import ts from "typescript";
import { describe, expect, it } from "vitest";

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

const SESSION_REFUSED = "refuses a missing session";
/** Not found counts: a few routes hide that a record exists from someone signed out. */
const REFUSAL_CODES = /^(401|403|404|UNAUTHORIZED|FORBIDDEN|NOT_FOUND)$/;

const contains = (node: ts.Node, wanted: (n: ts.Node) => boolean): boolean =>
  wanted(node) ||
  ts.forEachChild(node, (child) => contains(child, wanted) || undefined) ===
    true;

/** The variable or call a value starts from: `session` in `session?.user?.id`, `getSession` in `await getSession()`. */
function rootOf(node: ts.Node): string | null {
  if (ts.isIdentifier(node)) return node.text;
  return ts.isPropertyAccessExpression(node) ||
    ts.isAwaitExpression(node) ||
    ts.isCallExpression(node) ||
    ts.isParenthesizedExpression(node)
    ? rootOf(node.expression)
    : null;
}

/** Whether `name` holds the session in this function: read from `getSession`, or taken from a variable that was. */
function holdsSession(scope: ts.Node, name: string): boolean {
  const readFrom = (n: ts.Node) =>
    ts.isVariableDeclaration(n) && n.initializer
      ? { target: rootOf(n.name), source: rootOf(n.initializer) }
      : ts.isBinaryExpression(n) &&
          n.operatorToken.kind === ts.SyntaxKind.EqualsToken
        ? { target: rootOf(n.left), source: rootOf(n.right) }
        : null;
  return contains(scope, (n) => {
    const read = readFrom(n);
    if (read?.target !== name || !read.source || read.source === name) {
      return false;
    }
    return read.source === "getSession" || holdsSession(scope, read.source);
  });
}

const alternatives = (node: ts.Expression): ts.Expression[] =>
  ts.isBinaryExpression(node) &&
  node.operatorToken.kind === ts.SyntaxKind.BarBarToken
    ? [...alternatives(node.left), ...alternatives(node.right)]
    : [node];

/**
 * `getSession` alone is an optional read. It guards only through a branch taken
 * whenever the session it read is missing (`!session...`, alone or beside `||`)
 * that leaves the handler with a refusal written in that branch: a refusal
 * code elsewhere in the handler, or in a shared error table, proves nothing.
 */
function refusesMissingSession(node: ts.Node): string | null {
  if (!ts.isIfStatement(node)) return null;
  const { thenStatement } = node;
  const leaves = contains(
    thenStatement,
    (n) => ts.isReturnStatement(n) || ts.isThrowStatement(n),
  );
  const refuses = contains(
    thenStatement,
    (n) =>
      ((ts.isStringLiteral(n) || ts.isNumericLiteral(n)) &&
        REFUSAL_CODES.test(n.text)) ||
      (ts.isIdentifier(n) && /^unauthori[sz]ed/i.test(n.text)),
  );
  if (!leaves || !refuses) return null;
  let scope: ts.Node = node;
  while (scope.parent && !ts.isFunctionLike(scope)) scope = scope.parent;
  const isSessionMissing = alternatives(node.expression).some((part) => {
    const name =
      ts.isPrefixUnaryExpression(part) &&
      part.operator === ts.SyntaxKind.ExclamationToken &&
      rootOf(part.operand);
    return name ? holdsSession(scope, name) : false;
  });
  return isSessionMissing ? SESSION_REFUSED : null;
}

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

const MOBILE_SIGN_IN =
  "The app's way in, before a session exists; each door has its own limits.";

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
  "GET /api/mobile/v1/[[...notFound]]": NOT_FOUND,
  "POST /api/mobile/v1/[[...notFound]]": NOT_FOUND,
  "PUT /api/mobile/v1/[[...notFound]]": NOT_FOUND,
  "PATCH /api/mobile/v1/[[...notFound]]": NOT_FOUND,
  "DELETE /api/mobile/v1/[[...notFound]]": NOT_FOUND,
  "OPTIONS /api/mobile/v1/[[...notFound]]": NOT_FOUND,
  "POST /api/mobile/v1/auth/forgot-password": MOBILE_SIGN_IN,
  "POST /api/mobile/v1/auth/google": MOBILE_SIGN_IN,
  "POST /api/mobile/v1/auth/resend-code": MOBILE_SIGN_IN,
  "POST /api/mobile/v1/auth/reset-password": MOBILE_SIGN_IN,
  "POST /api/mobile/v1/auth/sign-in": MOBILE_SIGN_IN,
  "POST /api/mobile/v1/auth/sign-out":
    "Ends only the session it is called with; without one there is nothing to end.",
  "POST /api/mobile/v1/auth/sign-up": MOBILE_SIGN_IN,
  "POST /api/mobile/v1/auth/verify-email": MOBILE_SIGN_IN,
  "GET /api/mobile/v1/config":
    "What an installed app reads before anyone signs in: versions and features.",
  "POST /api/newsletter": FORM,
  "GET /api/newsletter/unsubscribe": LINK_PAGE,
  "POST /api/organizations/[orgId]/members": RETIRED,
  "GET /api/organizations/[orgId]/members/bulk": RETIRED,
  "POST /api/organizations/[orgId]/members/bulk": RETIRED,
  "PUT /api/organizations/[orgId]/members/bulk": RETIRED,
  "PATCH /api/organizations/[orgId]/members/bulk": RETIRED,
  "DELETE /api/organizations/[orgId]/members/bulk": RETIRED,
  "GET /api/organizations/public": PUBLIC_PAGE,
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
  "POST /api/privacy/export-link":
    "The random token mailed to the account's own address is the key.",
  "POST /api/privacy/keep-account":
    "The random token mailed to the account's own address is the key.",
  "POST /api/privacy/keep-address":
    "The random token mailed to the account's own address is the key.",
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
  "POST /api/user/email-change/undo":
    "The random token mailed to the replaced address is the key.",
  "POST /api/user/email-change/undo/request": FORM,
  "GET /api/user/experts": PUBLIC_PAGE,
  "GET /api/user/experts/[id]": PUBLIC_PAGE,
  "GET /api/user/experts/meta": PUBLIC_PAGE,
  "GET /api/user/pending-invites": "Signed out, it answers an empty list.",
  "GET /api/user/reviews": PUBLIC_PAGE,
  "GET /api/user/reviews/[id]": PUBLIC_PAGE,
};

const isGuarded = (names: Set<string>) =>
  GUARDS.some((name) => names.has(name)) || names.has(SESSION_REFUSED);

// What the auth helpers call inside themselves says nothing about the route.
const isSkipped = (file: string) => /^lib\/auth[-/.]/.test(file);

/** Nearest files first: most handlers name their guard themselves. */
const reachesGuard = (file: string, method: string) =>
  [0, 1, 2].some((maxHops) =>
    isGuarded(
      namesReachedFrom(file, method, {
        maxHops,
        isSkipped,
        label: refusesMissingSession,
      }),
    ),
  );

describe("what counts as refusing a missing session", () => {
  it.each([
    ["a 401", "if (!session?.user) return json({}, { status: 401 });", true],
    [
      "a file error",
      'if (!session?.user?.id) return fileApiError("UNAUTHORIZED");',
      true,
    ],
    [
      "a wider refusal",
      "if (!session || session.user.id !== id) { return json({}, { status: 403 }); }",
      true,
    ],
    [
      "a refusal through a variable taken from the session",
      "const user = session?.user; if (!user?.id) return json({}, { status: 401 });",
      true,
    ],
    [
      "no: another file error",
      'if (!row) return fileApiError("NOT_FOUND");',
      false,
    ],
    [
      "no: another value's 401",
      "if (!row) return json({}, { status: 401 });",
      false,
    ],
    ["no: an empty answer", "if (!session) return json({ rows: [] });", false],
    [
      "no: a refusal some missing sessions pass",
      "if (!session && row) return json({}, { status: 401 });",
      false,
    ],
  ])("%s", (_name, line, expected) => {
    const source = ts.createSourceFile(
      "route.ts",
      `async function GET() { const session = await getSession(); const row = await find(session); ${line} }`,
      ts.ScriptTarget.Latest,
      true,
    );
    expect(
      contains(source, (node) => refusesMissingSession(node) !== null),
    ).toBe(expected);
  });
});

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
