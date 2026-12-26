import Link from "next/link";
import { notFound } from "next/navigation";
import { requireOrgAccess } from "@/lib/auth-helpers";
import { hasOrgPermission } from "@/lib/auth/org-permissions";
import { EmptyState } from "@/components/dashboard/EmptyState";
import { Panel } from "@/components/dashboard/Panel";
import { Button } from "@/components/ui/button";
import { OrgSupportRequests } from "./OrgSupportRequests";

export default async function OrganizationSupportPage({
  params,
}: Readonly<{ params: Promise<{ orgId: string }> }>) {
  const { orgId } = await params;
  const access = await requireOrgAccess(orgId, { readOnly: true });
  if (access.error) notFound();
  if (hasOrgPermission(access.member, "supportRequests.org")) {
    return <OrgSupportRequests orgId={orgId} />;
  }
  return (
    <Panel>
      <EmptyState
        className="px-5"
        title="Need help with a session?"
        description="Open it in Appointments and choose Get help. Only you and the Familiarise team see what you write."
        action={
          <Button variant="outline" className="min-h-10" asChild>
            <Link href={`/dashboard/organization/${orgId}/appointments`}>
              My appointments
            </Link>
          </Button>
        }
      />
    </Panel>
  );
}
