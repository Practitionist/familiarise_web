/**
 * @jest-environment node
 */

// Every app/api write whose path names money, or that imports a money or
// booking writer module directly, must be refused in DEGRADED (and so when the
// phase is unreadable), or be listed below with a reviewed reason.

import fs from "node:fs";
import path from "node:path";

import {
  isMaintenanceExempt,
  isWriteBlockedInDegraded,
} from "../../lib/maintenance-edge";

const API_ROOT = path.join(__dirname, "..", "..", "app", "api");

const MONEY_WORD =
  /checkout|payment|purchase|refund|payout|wallet|invoice|top-up|earning|dispute|capture|billing|overage|ledger|tds|credit|settlement/i;

const REMOVAL =
  "Trust-and-safety removal; releases a seat and holds earnings, moves no money out; any refund goes through the gated support case.";

/** Reviewed writes that stay open in DEGRADED; each names why. */
const EXEMPT: Record<string, string> = {
  "POST /api/payments/discounts/validate":
    "Validates a code and writes nothing; the checkout that spends it is blocked.",
  "POST /api/incidents/remedies/[remedyId]/refund-now":
    "Only moves the remedy's due date forward; the refund runs in the settle job, which DEGRADED and OFFLINE hold.",
  "POST /api/admin/sessions/[occurrenceId]/attendance":
    "Re-reads Stream attendance and returns a verdict; stamps no outcome and starts no refund.",
  "POST /api/dev/mock-webhook":
    "Answers only when NODE_ENV is development; production refuses it.",
  "POST /api/admin/organizations/[orgId]/verify":
    "Verifying an org releases its sponsor trust park to READY or PENDING, which pays nobody; payouts stay held. Kept open by an earlier decision; flagged to the owner.",
  "POST /api/admin/incidents":
    "Records the incident window; its remedies and refunds run in the settle job, which DEGRADED and OFFLINE hold.",
  "POST /api/meetings/[meetingId]/stage":
    "Imports live-seat predicates only; moves a participant on or off stage.",
  "POST /api/scheduling/event-waitlist":
    "Joins a waitlist; the seat checks it imports only read.",
  "DELETE /api/scheduling/event-waitlist":
    "Leaves a waitlist; the seat checks it imports only read.",
  "POST /api/meetings/[meetingId]/remove": REMOVAL,
  "POST /api/participants/class/[classId]/remove": REMOVAL,
  "POST /api/participants/webinar/[webinarId]/remove": REMOVAL,
  "PUT /api/organizations/[orgId]/cancellation-policy":
    "Imports the policy's tiers and validator only; saves terms and moves no money.",
};

/** Payment modules whose functions move money or change its state. */
const PAYMENT_WRITERS =
  /^lib\/payments\/(operations|payouts|webhooks|checkout)\//;
const SESSION_OUTCOMES = "lib/backoffice/session-outcomes.ts";

function routeFiles(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return routeFiles(full);
    return entry.name === "route.ts" ? [full] : [];
  });
}

const WRITE_EXPORT =
  /export\s+(?:async\s+)?(?:function|const)\s+(POST|PUT|PATCH|DELETE)\b/g;

const REPO_ROOT = path.join(__dirname, "..", "..");
const VALUE_IMPORT = /^\s*import\s+(?!type\b)[^;]*?from\s+["']([^"']+)["']/gm;

/** Repo-relative files this route imports values from (`@/` and relative specifiers). */
function importedModules(file: string, source: string): string[] {
  return [...source.matchAll(VALUE_IMPORT)].flatMap(([, spec]) => {
    let base: string;
    if (spec.startsWith("@/")) base = path.join(REPO_ROOT, spec.slice(2));
    else if (spec.startsWith("."))
      base = path.resolve(path.dirname(file), spec);
    else return [];
    const found = [
      `${base}.ts`,
      `${base}.tsx`,
      path.join(base, "index.ts"),
    ].find((candidate) => fs.existsSync(candidate));
    return found
      ? [path.relative(REPO_ROOT, found).split(path.sep).join("/")]
      : [];
  });
}

/** A booking module that imports a payment writer directly is a writer too (request again, incident rebook, seat leave). */
const BOOKING_WRITERS = new Set(
  fs
    .readdirSync(path.join(REPO_ROOT, "lib", "booking"))
    .filter((name) => name.endsWith(".ts"))
    .map((name) => path.join(REPO_ROOT, "lib", "booking", name))
    .filter((file) =>
      importedModules(file, fs.readFileSync(file, "utf8")).some((module) =>
        PAYMENT_WRITERS.test(module),
      ),
    )
    .map((file) => path.relative(REPO_ROOT, file).split(path.sep).join("/")),
);

const isWriterModule = (module: string) =>
  PAYMENT_WRITERS.test(module) ||
  module === SESSION_OUTCOMES ||
  BOOKING_WRITERS.has(module);

const moneyWrites = routeFiles(API_ROOT).flatMap((file) => {
  const route = `/api/${path
    .relative(API_ROOT, path.dirname(file))
    .split(path.sep)
    .join("/")}`;
  const source = fs.readFileSync(file, "utf8");
  const writesMoney = importedModules(file, source).some(isWriterModule);
  if (!MONEY_WORD.test(route) && !writesMoney) return [];
  const url = route.replace(/\[[^\]]+\]/g, "seg1");
  return [...source.matchAll(WRITE_EXPORT)].map(([, method]) => ({
    key: `${method} ${route}`,
    method,
    url,
  }));
});

it("finds the money writes it guards", () => {
  expect(moneyWrites.length).toBeGreaterThan(50);
});

it("counts the session-outcome and incident-rebook writes, whose paths name no money", () => {
  const keys = moneyWrites.map((w) => w.key);
  expect(keys).toEqual(
    expect.arrayContaining([
      "POST /api/admin/sessions/[occurrenceId]/confirm",
      "POST /api/admin/sessions/[occurrenceId]/outcome",
      "POST /api/incidents/remedies/[remedyId]/rebook",
      "POST /api/bookings/[bookingId]/request-again",
    ]),
  );
});

it("refuses every money write in DEGRADED, or lists it with a reason", () => {
  const unguarded = moneyWrites
    .filter(
      ({ key, method, url }) =>
        !isWriteBlockedInDegraded(url, method) &&
        !isMaintenanceExempt(url) &&
        !(key in EXEMPT),
    )
    .map(({ key }) => key);

  expect(unguarded).toEqual([]);
});

it("keeps no stale exemption: each names a live write that stays open", () => {
  for (const key of Object.keys(EXEMPT)) {
    const [method, route] = key.split(" ");
    const file = path.join(API_ROOT, route.replace(/^\/api\//, ""), "route.ts");
    expect(fs.existsSync(file)).toBe(true);
    expect(
      [...fs.readFileSync(file, "utf8").matchAll(WRITE_EXPORT)].map(
        ([, exported]) => exported,
      ),
    ).toContain(method);
    expect(
      isWriteBlockedInDegraded(route.replace(/\[[^\]]+\]/g, "seg1"), method),
    ).toBe(false);
  }
});
