import { notFound, redirect } from "next/navigation";

import { requireOrgAccess } from "@/lib/auth-helpers";
import { accountSettingsHref } from "@/lib/dashboard/account-href";
import {
  mergedSettingsKey,
  orgSettingsHref,
  orgSettingsSectionsFor,
} from "@/lib/dashboard/org-settings-sections";

/** The layout draws the list of sections; an old `?tab=` link opens its section. */
export default async function OrgSettingsPage({
  params,
  searchParams,
}: Readonly<{
  params: Promise<{ orgId: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}>) {
  const { orgId } = await params;
  const sp = await searchParams;
  const access = await requireOrgAccess(orgId, { readOnly: true });
  if (access.error) notFound();

  const tab = Array.isArray(sp.tab) ? sp.tab[0] : sp.tab;
  if (!tab) return null;
  if (tab === "notifications") {
    redirect(
      accountSettingsHref(access.session.user, "notifications") ??
        `/dashboard/organization/${orgId}/home`,
    );
  }
  const key = mergedSettingsKey(tab) ?? tab;
  const sections = orgSettingsSectionsFor(access.member.role);
  const target = sections.find((s) => s.key === key) ?? sections[0];
  redirect(orgSettingsHref(orgId, target?.key));
}
