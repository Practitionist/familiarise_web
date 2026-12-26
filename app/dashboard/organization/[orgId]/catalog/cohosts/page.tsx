import { notFound } from "next/navigation";

import { requireOrgAccess } from "@/lib/auth-helpers";
import { InvitationsPanel } from "@/components/collaborators/InvitationsPanel";
import {
  DashboardHeader,
  DashboardContent,
} from "@/components/dashboard/PageScaffold";

import { OfferingsTabs } from "../../PageTabs";

/**
 * Offerings › Co-hosts: every hosted webinar and class plan and its
 * collaborators, whoever delivers it. `catalog.manage` on a hosting org.
 */
export default async function OrgCohostsPage({
  params,
}: Readonly<{ params: Promise<{ orgId: string }> }>) {
  const { orgId } = await params;

  const access = await requireOrgAccess(orgId, {
    readOnly: true,
    permission: "catalog.manage",
    canHost: true,
  });
  if (access.error) notFound();

  return (
    <>
      <DashboardHeader
        title="Offerings"
        description={`The team on every webinar and class ${access.org.name} hosts: invite, change a pending invitation, or remove a collaborator.`}
      />
      <OfferingsTabs orgId={orgId} current="cohosts" />
      <DashboardContent>
        <InvitationsPanel orgScope={orgId} orgView />
      </DashboardContent>
    </>
  );
}
