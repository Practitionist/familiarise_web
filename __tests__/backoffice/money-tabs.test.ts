/**
 * The staff sections are the admin sections reduced by BACKOFFICE_PERMISSIONS,
 * and every `/money/<key>` URL is one known section.
 */

import { expect, it } from "vitest";
import {
  MONEY_TAB_KEYS,
  findMoneyTab,
  moneyTabsFor,
} from "@/lib/backoffice/money-tabs";

it("serves the same five sections to staff and admin; a section's admin-only tabs check their own surface", () => {
  const staff = moneyTabsFor("STAFF").map((t) => t.key);
  expect(staff).toEqual([
    "payments",
    "refunds",
    "disputes",
    "payouts",
    "audit",
  ]);
  expect(moneyTabsFor("ADMIN").map((t) => t.key)).toEqual([...MONEY_TAB_KEYS]);
  expect([...MONEY_TAB_KEYS]).toEqual([
    "payments",
    "refunds",
    "disputes",
    "payouts",
    "audit",
  ]);
});

it("resolves every section key, the audit log included, and nothing else", () => {
  for (const key of MONEY_TAB_KEYS) expect(findMoneyTab(key)?.key).toBe(key);
  expect(findMoneyTab("audit")?.label).toBe("Activity log");
  expect(findMoneyTab("class-series")).toBeUndefined();
});

it("serves no reconcile or incidents section; both live on System health", () => {
  expect(findMoneyTab("reconcile")).toBeUndefined();
  expect(findMoneyTab("incidents")).toBeUndefined();
});

it("serves no earnings, org-payouts, approvals or support-spend section", () => {
  for (const gone of [
    "earnings",
    "org-payouts",
    "approvals",
    "support-spend",
  ]) {
    expect(findMoneyTab(gone)).toBeUndefined();
  }
});

it("has no class-series section", () => {
  expect(moneyTabsFor("ADMIN").map((t) => t.key)).not.toContain("class-series");
});
