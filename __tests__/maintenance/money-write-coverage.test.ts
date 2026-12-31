/**
 * @vitest-environment node
 */

// Every app/api write whose path names money, or that imports a money or
// booking writer module directly, must be refused in DEGRADED (and so when the
// phase is unreadable), or be listed below with a reviewed reason.

import { expect, it } from "vitest";
import fs from "node:fs";
import path from "node:path";

import {
  isMaintenanceExempt,
  isWriteBlockedInDegraded,
} from "../../lib/maintenance-edge";

const API_ROOT = path.join(__dirname, "..", "..", "app", "api");

const MONEY_WORD =
  /checkout|payment|purchase|refund|payout|wallet|invoice|top-up|earning|dispute|capture|billing|overage|ledger|tds|credit|settlement/i;

const PROFILE_WRITE =
  "Saves or deletes an expert's profile; imports only the expert row's payout lock, which the deletion takes first, and a profile with any money history is never deleted. Moves no money.";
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
  "POST /api/appointments/[appointmentId]/run-anyway":
    "Confirms an event so it is not cancelled for low numbers; moves no money, and the cancel it prevents is held in maintenance.",
  "POST /api/dev/mock-webhook":
    "Answers only when NODE_ENV is development; production refuses it.",
  "POST /api/admin/organizations/[orgId]/verify":
    "Verifying an org releases its sponsor trust park to READY or PENDING, which pays nobody; payouts stay held. Kept open by an earlier decision; flagged to the owner.",
  "POST /api/admin/incidents":
    "Records the incident window; its remedies and refunds run in the settle job, which DEGRADED and OFFLINE hold.",
  "DELETE /api/organizations/[orgId]/catalog":
    "Archives an offering; it imports the live-seat predicate only, for the list its GET answers.",
  "POST /api/meetings/[meetingId]/stage":
    "Imports live-seat predicates only; moves a participant on or off stage.",
  "DELETE /api/meetings/[meetingId]/stage":
    "Imports live-seat predicates only; withdraws the caller's own request to speak.",
  "POST /api/scheduling/event-waitlist":
    "Joins a waitlist; the seat checks it imports only read.",
  "DELETE /api/scheduling/event-waitlist":
    "Leaves a waitlist; the seat checks it imports only read.",
  "POST /api/staff/moderation/reports/[reportId]/action":
    "Its ban and suspension cancel bookings and refund after commit, so its handler refuses them in maintenance before the commit; other actions refund nothing.",
  "PATCH /api/admin/team/members/[userId]":
    "A suspension cancels bookings and refunds after commit, so its handler refuses it in maintenance before the commit; reactivation refunds nothing.",
  "POST /api/admin/incidents/[incidentId]/settle":
    "Runs the incident settlement now, which refunds seats, so its handler refuses it in maintenance before any refund.",
  "POST /api/admin/reconcile/[job]":
    "Runs a reconcile job in-process, which can confirm captures and settle refunds, so its handler refuses it in maintenance before the job starts.",
  "POST /api/staff/moderation/reports/[reportId]/unban":
    "Lifts a ban and restores Stream access; refunds nothing.",
  "POST /api/support/cases/[caseId]/actions":
    "Its refunding branches are gated inside: refund review through its money door, a conduct-removal overturn in performCaseAction; other actions refund nothing.",
  "POST /api/support/appeals":
    "Opens an appeal case; imports only the case error type.",
  "POST /api/support/evidence/[requestId]":
    "Answers an evidence request; imports only the recipients helper.",
  "POST /api/meetings/[meetingId]/remove": REMOVAL,
  "POST /api/participants/class/[classId]/remove": REMOVAL,
  "POST /api/participants/webinar/[webinarId]/remove": REMOVAL,
  "PUT /api/user/experts/[id]": PROFILE_WRITE,
  "PATCH /api/user/experts/[id]": PROFILE_WRITE,
  "DELETE /api/user/experts/[id]": PROFILE_WRITE,
  "PUT /api/expert/tax-info":
    "Saves the expert's PAN and the name on it, which returns their payout accounts to waiting; moves no money, and the payout jobs DEGRADED holds read the result later.",
  "POST /api/admin/users/[userId]/tax-info/verify-pan":
    "Verifies or rejects a PAN and re-checks the payout accounts' names against it; moves no money, and the payout jobs DEGRADED holds read the result later.",
  "PUT /api/organizations/[orgId]/cancellation-policy":
    "Imports the policy's tiers and validator only; saves terms and moves no money.",
  "POST /api/admin/payout-controls/stop":
    "A brake: stops minting and sending on both payout rails and moves no money, so it works in any phase.",
  "POST /api/admin/payout-controls/experts/[expertProfileId]/pause":
    "A brake: holds one expert's payouts and moves no money, so it works in any phase.",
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

function libFiles(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return libFiles(full);
    return entry.name.endsWith(".ts") ? [full] : [];
  });
}
const repoPath = (file: string) =>
  path.relative(REPO_ROOT, file).split(path.sep).join("/");

/** Modules that call the refund front door, `driveRefundOwed`, often after their own commit. */
const REFUND_DOOR_IMPORT =
  /import\s*{[^}]*\bdriveRefundOwed\b[^}]*}\s*from\s*["'][^"']*refund-owed["']/;
const REFUND_CALLERS = new Set(
  libFiles(path.join(REPO_ROOT, "lib"))
    .filter((file) => REFUND_DOOR_IMPORT.test(fs.readFileSync(file, "utf8")))
    .map(repoPath),
);

/** Domain orchestrators one step in front of a refund caller, as moderation side effects are. */
const REFUND_FRONTS = new Set(
  ["moderation", "support", "booking", "api"]
    .flatMap((domain) => libFiles(path.join(REPO_ROOT, "lib", domain)))
    .filter((file) =>
      importedModules(file, fs.readFileSync(file, "utf8")).some((module) =>
        REFUND_CALLERS.has(module),
      ),
    )
    .map(repoPath),
);

const isLibWriter = (module: string) =>
  PAYMENT_WRITERS.test(module) ||
  module === SESSION_OUTCOMES ||
  BOOKING_WRITERS.has(module) ||
  REFUND_CALLERS.has(module) ||
  REFUND_FRONTS.has(module);

/** A job core a route runs in-process (scripts/, jobs/) is the route's own code when it imports a writer. */
const JOB_CORE_WRITERS = new Set(
  ["scripts", "jobs"]
    .flatMap((dir) => libFiles(path.join(REPO_ROOT, dir)))
    .filter((file) =>
      importedModules(file, fs.readFileSync(file, "utf8")).some(isLibWriter),
    )
    .map(repoPath),
);

const isWriterModule = (module: string) =>
  isLibWriter(module) || JOB_CORE_WRITERS.has(module);

/** Writes whose money step is refused in a handler before it commits; each names the file that must keep calling the gate. */
const HANDLER_GATED: Record<string, string> = {
  "POST /api/staff/moderation/reports/[reportId]/action":
    "app/api/staff/moderation/reports/[reportId]/action/route.ts",
  "PATCH /api/admin/team/members/[userId]":
    "app/api/admin/team/members/[userId]/route.ts",
  "POST /api/admin/incidents/[incidentId]/settle":
    "app/api/admin/incidents/[incidentId]/settle/route.ts",
  "POST /api/admin/reconcile/[job]": "app/api/admin/reconcile/[job]/route.ts",
  "POST /api/support/cases/[caseId]/actions": "lib/support/case-actions.ts",
};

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

it("counts the writes that reach the refund door after their commit", () => {
  expect(REFUND_CALLERS).toContain("lib/moderation/cancel-user-engagements.ts");
  expect(REFUND_FRONTS).toContain("lib/moderation/side-effects.ts");
  expect(JOB_CORE_WRITERS).toContain(
    "scripts/appointments/settle-platform-incidents.ts",
  );
  expect(moneyWrites.map((w) => w.key)).toEqual(
    expect.arrayContaining([
      "POST /api/staff/moderation/reports/[reportId]/action",
      "PATCH /api/admin/team/members/[userId]",
      "POST /api/admin/incidents/[incidentId]/settle",
    ]),
  );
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

it("keeps every handler-gated write calling the shared maintenance gate", () => {
  for (const [key, gateFile] of Object.entries(HANDLER_GATED)) {
    expect(Object.keys(EXEMPT)).toContain(key);
    const source = fs.readFileSync(path.join(REPO_ROOT, gateFile), "utf8");
    expect({
      key,
      gated: /\b(assertMoneyEffectMayRun|moneyEffectRefusal)\(/.test(source),
    }).toEqual({ key, gated: true });
  }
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
