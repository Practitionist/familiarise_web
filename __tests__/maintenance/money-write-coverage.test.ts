/**
 * @jest-environment node
 */

// Every app/api write whose path names money must be refused in DEGRADED (and
// so when the phase is unreadable), or be listed below with a reviewed reason.

import fs from "node:fs";
import path from "node:path";

import {
  isMaintenanceExempt,
  isWriteBlockedInDegraded,
} from "../../lib/maintenance-edge";

const API_ROOT = path.join(__dirname, "..", "..", "app", "api");

const MONEY_WORD =
  /checkout|payment|purchase|refund|payout|wallet|invoice|top-up|earning|dispute|capture|billing|overage|ledger|tds|credit|settlement/i;

/** Money-named writes that move no money themselves; each reason is reviewed. */
const EXEMPT: Record<string, string> = {
  "POST /api/payments/discounts/validate":
    "Validates a code and writes nothing; the checkout that spends it is blocked.",
  "POST /api/incidents/remedies/[remedyId]/refund-now":
    "Only moves the remedy's due date forward; the refund runs in the settle job, which DEGRADED and OFFLINE hold.",
  "PATCH /api/organizations/[orgId]/billing-account":
    "Account settings (billing email, lower credit limit, funding source); moves no money, and the checkout a funding source drives is blocked.",
};

function routeFiles(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return routeFiles(full);
    return entry.name === "route.ts" ? [full] : [];
  });
}

const WRITE_EXPORT =
  /export\s+(?:async\s+)?(?:function|const)\s+(POST|PUT|PATCH|DELETE)\b/g;

const moneyWrites = routeFiles(API_ROOT).flatMap((file) => {
  const route = `/api/${path
    .relative(API_ROOT, path.dirname(file))
    .split(path.sep)
    .join("/")}`;
  if (!MONEY_WORD.test(route)) return [];
  const url = route.replace(/\[[^\]]+\]/g, "seg1");
  return [...fs.readFileSync(file, "utf8").matchAll(WRITE_EXPORT)].map(
    ([, method]) => ({ key: `${method} ${route}`, method, url }),
  );
});

it("finds the money writes it guards", () => {
  expect(moneyWrites.length).toBeGreaterThan(50);
});

it("refuses every money-named write in DEGRADED, or lists it with a reason", () => {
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

it("keeps no stale exemption", () => {
  const live = new Map(moneyWrites.map((w) => [w.key, w]));
  for (const key of Object.keys(EXEMPT)) {
    const write = live.get(key);
    expect(write).toBeDefined();
    expect(write && isWriteBlockedInDegraded(write.url, write.method)).toBe(
      false,
    );
  }
});
