import { notFound, redirect } from "next/navigation";
import type { ReactNode } from "react";

import { requireOrgAccess } from "@/lib/auth-helpers";
import {
  isOrgSettingsKey,
  mergedSettingsKey,
  orgSettingsHref,
  orgSettingsSectionsFor,
  type OrgSettingsKey,
} from "@/lib/dashboard/org-settings-sections";

import { BillingContactPanel } from "../BillingContactPanel";
import { DataExportsPanel } from "../DataExportsPanel";
import { OwnersPanel } from "../OwnersPanel";
import { ProfilePanel } from "../ProfilePanel";
import { RulesPanel } from "../RulesPanel";
import { SignInPanel } from "../SignInPanel";
import { TaxPanel } from "../TaxPanel";
import { WebhooksPanel } from "../WebhooksPanel";

const PANELS: Record<OrgSettingsKey, (orgId: string) => ReactNode> = {
  general: (orgId) => <ProfilePanel orgId={orgId} />,
  rules: (orgId) => <RulesPanel orgId={orgId} />,
  owners: (orgId) => <OwnersPanel orgId={orgId} />,
  tax: (orgId) => <TaxPanel orgId={orgId} />,
  billing: (orgId) => <BillingContactPanel orgId={orgId} />,
  sso: (orgId) => <SignInPanel orgId={orgId} />,
  "data-exports": (orgId) => <DataExportsPanel orgId={orgId} />,
  webhooks: (orgId) => <WebhooksPanel orgId={orgId} />,
};

/** One settings section, gated by its own permission; the layout tells a role without it so. */
export default async function OrgSettingsSectionPage({
  params,
}: Readonly<{ params: Promise<{ orgId: string; section: string }> }>) {
  const { orgId, section } = await params;
  const merged = mergedSettingsKey(section);
  if (merged) redirect(orgSettingsHref(orgId, merged));
  if (!isOrgSettingsKey(section)) notFound();
  const access = await requireOrgAccess(orgId, { readOnly: true });
  if (access.error) notFound();
  const allowed = orgSettingsSectionsFor(access.member.role).some(
    (s) => s.key === section,
  );
  return allowed ? PANELS[section](orgId) : null;
}
