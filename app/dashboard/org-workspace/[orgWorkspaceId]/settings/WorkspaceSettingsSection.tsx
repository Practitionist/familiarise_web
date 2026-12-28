"use client";

/**
 * The "open this first" choice (read by lib/dashboard/landing.ts).
 *
 * The IDOR check (`orgWorkspaceProfileId === orgWorkspaceId`) runs
 * server-side on every API call. Hydrates from WorkspaceSettingsPage's
 * prefetch.
 */

import { useQuery } from "@tanstack/react-query";

import { ErrorState } from "@/components/dashboard/ErrorState";
import { PanelSkeleton } from "@/components/dashboard/PanelSkeleton";

import { DefaultLandingOrgSection } from "./components/DefaultLandingOrgSection";
import { fetchSettings } from "./utils/api";

export function WorkspaceSettingsSection({
  orgWorkspaceId,
}: Readonly<{ orgWorkspaceId: string }>) {
  const settings = useQuery({
    queryKey: ["org-workspace-settings", orgWorkspaceId],
    queryFn: () => fetchSettings(orgWorkspaceId),
  });

  if (settings.data) {
    return (
      <DefaultLandingOrgSection
        orgWorkspaceId={orgWorkspaceId}
        current={settings.data.profile.defaultLandingOrganizationId}
        candidates={settings.data.candidateOrgs}
      />
    );
  }
  if (settings.isError) {
    return (
      <ErrorState
        title="We couldn’t load your choice"
        description="Nothing has changed. Check your connection and try again."
        onRetry={() => void settings.refetch()}
      />
    );
  }
  return <PanelSkeleton />;
}
