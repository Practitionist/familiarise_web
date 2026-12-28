import { redirect } from "next/navigation";

import { requireOrgAccess } from "@/lib/auth-helpers";

import { ImportPeople } from "./ImportPeople";

/** Import invites learners, so it needs `invitations.manage` on an organisation that sponsors. */
export default async function ImportPeoplePage({
  params,
}: Readonly<{ params: Promise<{ orgId: string }> }>) {
  const { orgId } = await params;
  const access = await requireOrgAccess(orgId, {
    readOnly: true,
    permission: "invitations.manage",
  });
  if (access.error || !access.org.canSponsor) {
    redirect(`/dashboard/organization/${orgId}/members`);
  }
  return <ImportPeople orgId={orgId} />;
}
