import { notFound, redirect } from "next/navigation";

import { requireOrgAccess } from "@/lib/auth-helpers";
import { hasOrgPermission } from "@/lib/auth/org-permissions";
import { deliversForOrg } from "@/lib/dashboard/nav/organization";
import { InvitationsPanel } from "@/components/collaborators/InvitationsPanel";
import {
  DashboardHeader,
  DashboardContent,
} from "@/components/dashboard/PageScaffold";
import { withQuery } from "@/lib/navigation/with-query";

/**
 * Co-hosting: a delivering member's own plans with this org. Viewers who
 * manage offerings read the same plans in Offerings › Co-hosts, so this address
 * forwards them there. Needs `canHost`. B2C plans stay on the personal expert
 * dashboard.
 */
export default async function OrgCollaborationsPage({
  params,
  searchParams,
}: Readonly<{
  params: Promise<{ orgId: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}>) {
  const { orgId } = await params;

  const access = await requireOrgAccess(orgId, {
    readOnly: true,
    canHost: true,
  });
  if (access.error) notFound();

  if (hasOrgPermission(access.member, "catalog.manage")) {
    redirect(
      withQuery(
        `/dashboard/organization/${orgId}/catalog/cohosts`,
        await searchParams,
      ),
    );
  }
  if (!deliversForOrg(access.member)) notFound();

  return (
    <>
      <DashboardHeader
        title="Co-hosting"
        description={`Invitations to answer, the plans you help deliver, and the teams on your own webinars and classes at ${access.org.name}.`}
      />
      <DashboardContent>
        <InvitationsPanel orgScope={orgId} orgView={false} />
      </DashboardContent>
    </>
  );
}
