"use client";

import { useQuery } from "@tanstack/react-query";
import Link from "next/link";
import { useParams, usePathname } from "next/navigation";
import type { ReactNode } from "react";

import { EmptyState } from "@/components/dashboard/EmptyState";
import { PageHeader } from "@/components/dashboard/PageScaffold";
import { Panel } from "@/components/dashboard/Panel";
import { PanelSkeleton } from "@/components/dashboard/PanelSkeleton";
import {
  SettingsLayout,
  type SettingsNavSection,
} from "@/components/dashboard/SettingsLayout";
import { Button } from "@/components/ui/button";
import { getJson, orgApi } from "@/lib/dashboard/org-commerce/request";
import {
  isOrgSettingsKey,
  orgSettingsGroups,
  orgSettingsHref,
  type OrgSettingsKey,
} from "@/lib/dashboard/org-settings-sections";

import { counted } from "../billing/billing-words";
import { useOrgRole } from "../useOrgRole";
import { addressMissing, useSettings } from "./settings-api";
import { domainClaimsSchema, domainsKey } from "./SignInPanel";
import { connectionsKey, connectionsSchema } from "./WebhooksPanel";

type Statuses = Partial<Record<OrgSettingsKey, SettingsNavSection["status"]>>;

/** Where each section stands; a read that fails leaves its row without a status. */
function useStatuses(orgId: string): { statuses: Statuses; address: boolean } {
  const { can, isLoading } = useOrgRole(orgId);
  const settings = useSettings(
    orgId,
    !isLoading && (can("settings.manage") || can("billing.manage")),
  ).data;
  const domains = useQuery({
    queryKey: domainsKey(orgId),
    queryFn: () => getJson(orgApi(orgId, "domain-claims"), domainClaimsSchema),
    enabled: !isLoading && can("identity.read"),
  }).data?.data.filter((d) => d.verifiedAt !== null).length;
  const connections = useQuery({
    queryKey: connectionsKey(orgId),
    queryFn: () => getJson(orgApi(orgId, "webhooks"), connectionsSchema),
    enabled: !isLoading && can("integrations.manage"),
  }).data?.data;
  const failing = connections?.some(
    (c) =>
      c.status !== "PAUSED" && (c.failureCount > 0 || c.status !== "ACTIVE"),
  );
  const address =
    settings !== undefined &&
    settings.profile.canSponsor &&
    addressMissing(settings);
  return {
    address,
    statuses: {
      general: settings?.profile.isPublic
        ? { label: "Shown on Explore", tone: "success" }
        : undefined,
      tax: address ? { label: "Address missing", tone: "caution" } : undefined,
      sso: domains
        ? { label: counted(domains, "domain"), tone: "neutral" }
        : undefined,
      webhooks: failing
        ? { label: "Needs a look", tone: "critical" }
        : connections?.length
          ? { label: `${connections.length} connected`, tone: "neutral" }
          : undefined,
    },
  };
}

/** Settings opens on a list of the sections a role may use; each section has its own address. */
export default function OrgSettingsLayout({
  children,
}: Readonly<{ children: ReactNode }>) {
  const { orgId } = useParams<{ orgId: string }>();
  const pathname = usePathname();
  const { role, can, orgName, isLoading } = useOrgRole(orgId);
  const { statuses, address } = useStatuses(orgId);
  // The role reads as Member while loading, which would flash the wrong page.
  if (isLoading) return <PanelSkeleton variant="form" />;

  const groups = orgSettingsGroups(orgId, role).map((group) => ({
    ...group,
    sections: group.sections.map((s) => ({ ...s, status: statuses[s.key] })),
  }));
  const hub = orgSettingsHref(orgId);
  if (groups.length === 0) {
    return (
      <>
        <PageHeader title="Organisation settings" />
        <Panel>
          <EmptyState
            title="These settings aren’t for your role"
            description="Owners and finance change them. Your own settings are in the menu under your picture."
            action={
              <Button asChild className="min-h-10">
                <Link href={`/dashboard/organization/${orgId}/home`}>
                  Go to Overview
                </Link>
              </Button>
            }
          />
        </Panel>
      </>
    );
  }
  const section = pathname.slice(hub.length + 1).split("/")[0];
  if (
    isOrgSettingsKey(section) &&
    !groups.some((g) => g.sections.some((s) => s.key === section))
  ) {
    return (
      <>
        <PageHeader title="Organisation settings" />
        <Panel>
          <EmptyState
            title="This section isn’t for your role"
            description="Ask an owner if you need it."
            action={
              <Button asChild variant="outline" className="min-h-10">
                <Link href={hub}>See your settings</Link>
              </Button>
            }
          />
        </Panel>
      </>
    );
  }

  return (
    <SettingsLayout
      wide
      title="Organisation settings"
      description={`For everyone at ${orgName}. Your own settings are under your picture.`}
      groups={groups}
      basePath={hub}
      needs={
        address && can("settings.ownerFields")
          ? [
              {
                sectionKey: "tax",
                title: "Add your address so we can send invoices",
                section: "Tax and address",
                action: "Add it",
                href: orgSettingsHref(orgId, "tax"),
              },
            ]
          : []
      }
    >
      {children}
    </SettingsLayout>
  );
}
