/**
 * The staff sections are the admin sections reduced by BACKOFFICE_PERMISSIONS,
 * every `/money/<key>` URL is one known section, and a section link carries
 * its query.
 */

import {
  MONEY_TAB_KEYS,
  findMoneyTab,
  moneyHubHref,
  moneyTabsFor,
} from "@/lib/backoffice/money-tabs";

it("hides the admin-only sections from staff and keeps the rest", () => {
  const staff = moneyTabsFor("STAFF").map((t) => t.key);
  expect(staff).toEqual([
    "payments",
    "refunds",
    "disputes",
    "payouts",
    "support-spend",
    "audit",
  ]);
  expect(moneyTabsFor("ADMIN").map((t) => t.key)).toEqual([...MONEY_TAB_KEYS]);
});

it("resolves every section key, the audit log included, and nothing else", () => {
  for (const key of MONEY_TAB_KEYS) expect(findMoneyTab(key)?.key).toBe(key);
  expect(findMoneyTab("audit")?.label).toBe("Audit log");
  expect(findMoneyTab("class-series")).toBeUndefined();
});

it("carries the old query onto the hub URL", () => {
  expect(moneyHubHref("/dashboard/admin", "payouts", { tab: "earnings" })).toBe(
    "/dashboard/admin/money/payouts?tab=earnings",
  );
});

it("serves no reconcile or incidents section; both live on System health", () => {
  expect(findMoneyTab("reconcile")).toBeUndefined();
  expect(findMoneyTab("incidents")).toBeUndefined();
});

it("has no class-series section", () => {
  expect(moneyTabsFor("ADMIN").map((t) => t.key)).not.toContain("class-series");
});
