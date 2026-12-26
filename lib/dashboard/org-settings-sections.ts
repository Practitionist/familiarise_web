/**
 * Organisation settings: one address per section under
 * `/dashboard/organization/<id>/settings/<key>`, grouped for the shared
 * SettingsLayout. Each carries the gate its server routes use, so a role never
 * sees a section that refuses it. A role that may only read a section sees it
 * without the controls. Pure: the shells, Find and the section pages share it.
 */

import type { OrgRole } from "@prisma/client";

import { hasOrgPermission, type OrgSurface } from "@/lib/auth/org-permissions";

export type OrgSettingsKey =
  | "general"
  | "rules"
  | "owners"
  | "tax"
  | "billing"
  | "sso"
  | "data-exports"
  | "webhooks";

export interface OrgSettingsSection {
  key: OrgSettingsKey;
  group: "Your organisation" | "Money" | "Sign-in" | "Data";
  label: string;
  description: string;
  show: (can: (surface: OrgSurface) => boolean) => boolean;
}

export const ORG_SETTINGS_SECTIONS: readonly OrgSettingsSection[] = [
  {
    key: "general",
    group: "Your organisation",
    label: "Profile",
    description: "Name, description, logo and banner",
    show: (can) => can("settings.manage"),
  },
  {
    key: "rules",
    group: "Your organisation",
    label: "Booking rules",
    description: "Refunds when you cancel, and how long recordings are kept",
    show: (can) =>
      can("settings.cancellationPolicy.publish") || can("settings.ownerFields"),
  },
  {
    key: "owners",
    group: "Your organisation",
    label: "Ownership and closing",
    description: "Owners, leaving, and closing the organisation",
    show: (can) => can("settings.manage"),
  },
  {
    key: "tax",
    group: "Money",
    label: "Tax and address",
    description: "GST, PAN and the address on invoices",
    // Finance reads the address its invoices carry; only an owner changes it.
    show: (can) => can("settings.ownerFields") || can("billing.manage"),
  },
  {
    key: "billing",
    group: "Money",
    label: "Billing contact",
    description: "Who gets invoices, and how you pay",
    show: (can) => can("billing.manage"),
  },
  {
    key: "sso",
    group: "Sign-in",
    label: "Domains and sign-in",
    description: "Let people sign in with their work account",
    show: (can) => can("identity.read"),
  },
  {
    key: "data-exports",
    group: "Data",
    label: "Download your data",
    description: "People or money, as one file",
    show: (can) => can("dataExports.people") || can("dataExports.finance"),
  },
  {
    key: "webhooks",
    group: "Data",
    label: "Connect your systems",
    description: "Tell your own software when something happens",
    show: (can) => can("integrations.manage"),
  },
];

/** Section addresses that were merged into another; the old ones still open it. */
const MERGED: Record<string, OrgSettingsKey> = { branding: "general" };

/** The sections a role may open, in nav order. */
export function orgSettingsSectionsFor(role: OrgRole): OrgSettingsSection[] {
  const can = (surface: OrgSurface) => hasOrgPermission({ role }, surface);
  return ORG_SETTINGS_SECTIONS.filter((s) => s.show(can));
}

/** Whether the avatar menu offers "<Org> settings" at all. */
export function canOpenOrgSettings(role: OrgRole): boolean {
  return orgSettingsSectionsFor(role).length > 0;
}

export function orgSettingsHref(orgId: string, key?: OrgSettingsKey): string {
  const base = `/dashboard/organization/${orgId}/settings`;
  return key ? `${base}/${key}` : base;
}

/** The sections grouped under their titles, for SettingsLayout and Find. */
export function orgSettingsGroups(
  orgId: string,
  role: OrgRole,
): {
  title: string;
  sections: {
    key: OrgSettingsKey;
    label: string;
    description: string;
    href: string;
  }[];
}[] {
  const groups: ReturnType<typeof orgSettingsGroups> = [];
  for (const s of orgSettingsSectionsFor(role)) {
    const section = {
      key: s.key,
      label: s.label,
      description: s.description,
      href: orgSettingsHref(orgId, s.key),
    };
    const last = groups.at(-1);
    if (last?.title === s.group) last.sections.push(section);
    else groups.push({ title: s.group, sections: [section] });
  }
  return groups;
}

export function isOrgSettingsKey(
  value: string | undefined,
): value is OrgSettingsKey {
  return ORG_SETTINGS_SECTIONS.some((s) => s.key === value);
}

/** Where a merged section went, or null for a section that never existed. */
export const mergedSettingsKey = (value: string): OrgSettingsKey | null =>
  MERGED[value] ?? null;

/** "<Org name> settings" for the avatar menu, the name capped. */
export function orgSettingsLabel(orgName: string, max = 28): string {
  const name = orgName.length > max ? `${orgName.slice(0, max - 1)}…` : orgName;
  return `${name} settings`;
}
