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
  // Its Earnings, Organisations and Approvals tabs each check their own surface.
  payouts: { label: "Payouts", surface: "payouts.read" },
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
