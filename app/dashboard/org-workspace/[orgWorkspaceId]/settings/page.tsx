import { LinkRow } from "@/components/dashboard/LinkRow";
import {
  DashboardContent,
  DashboardHeader,
} from "@/components/dashboard/PageScaffold";
import { Panel, PanelRows } from "@/components/dashboard/Panel";

import { WorkspaceSettingsPage } from "./WorkspaceSettingsPage";

export default async function OrgWorkspaceSettingsPage({
  params,
}: Readonly<{ params: Promise<{ orgWorkspaceId: string }> }>) {
  const { orgWorkspaceId } = await params;
  const base = `/dashboard/org-workspace/${orgWorkspaceId}/settings`;
  return (
    <>
      <DashboardHeader
        title="Workspace settings"
        description="How this page works for you. Each organisation has its own settings."
      />
      <DashboardContent>
        <Panel title="When you sign in" padded>
          <WorkspaceSettingsPage orgWorkspaceId={orgWorkspaceId} />
        </Panel>
        <Panel title="Yours">
          <PanelRows>
            <LinkRow
              href={`${base}/notifications`}
              title="Notifications"
              detail="Which messages and emails reach you"
            />
            <LinkRow
              href={`${base}/account`}
              title="Account"
              detail="Sign-in, devices and data permissions"
            />
          </PanelRows>
        </Panel>
      </DashboardContent>
    </>
  );
}
