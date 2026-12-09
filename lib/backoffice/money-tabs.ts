import type { PlatformRole } from "@prisma/client";

import {
  hasBackofficePermission,
  type BackofficeSurface,
} from "@/lib/auth/backoffice-permissions";

/**
 * The sections served by `<tree>/money/<key>`, one URL each. The sidebar
 * places each one in a group, and both the sidebar and the page guard filter
 * through BACKOFFICE_PERMISSIONS, so a section is never shown to a role whose
 * page guard would then turn it away.
 */
export const MONEY_TAB_KEYS = [
  "payments",
  "refunds",
  "disputes",
  "payouts",
  "org-payouts",
  "earnings",
  "approvals",
  "support-spend",
  "audit",
] as const;
export type MoneyTabKey = (typeof MONEY_TAB_KEYS)[number];

export interface MoneyTab {
  key: MoneyTabKey;
  label: string;
  surface: BackofficeSurface;
}

const SECTIONS: Record<MoneyTabKey, Omit<MoneyTab, "key">> = {
  payments: { label: "Payments", surface: "payments.read" },
  refunds: { label: "Refunds", surface: "refunds.read" },
  disputes: { label: "Disputes", surface: "disputes.read" },
  payouts: { label: "Payouts", surface: "payouts.read" },
  // The section is the approve, hold and release actions, so admin.
  "org-payouts": { label: "Org payouts", surface: "payouts.manage" },
  // The section is the hold and release actions, so admin; the earnings read
  // itself follows `payouts.read`.
  earnings: { label: "Earnings", surface: "payouts.manage" },
  approvals: { label: "Approvals", surface: "payments.manage" },
  // Read from the audit log, so it follows that log's scoping: staff see
  // their own row, admins every operator.
  "support-spend": { label: "Support spend", surface: "opsLog.read" },
  audit: { label: "Audit log", surface: "opsLog.read" },
};

export function moneyTab(key: MoneyTabKey): MoneyTab {
  return { key, ...SECTIONS[key] };
}

const MONEY_TABS: readonly MoneyTab[] = MONEY_TAB_KEYS.map(moneyTab);

export function moneyTabsFor(audience: PlatformRole): MoneyTab[] {
  return MONEY_TABS.filter((t) => hasBackofficePermission(audience, t.surface));
}

export function findMoneyTab(key: string): MoneyTab | undefined {
  return MONEY_TABS.find((t) => t.key === key);
}

type SearchParams = Record<string, string | string[] | undefined>;

/** A money section's URL with a query. */
export function moneyHubHref(
  treePath: string,
  tabKey: string,
  searchParams: SearchParams = {},
): string {
  const query = new URLSearchParams();
  for (const [key, value] of Object.entries(searchParams)) {
    for (const v of Array.isArray(value) ? value : [value]) {
      if (v !== undefined) query.append(key, v);
    }
  }
  const qs = query.toString();
  const suffix = qs ? `?${qs}` : "";
  return `${treePath}/money/${tabKey}${suffix}`;
}
