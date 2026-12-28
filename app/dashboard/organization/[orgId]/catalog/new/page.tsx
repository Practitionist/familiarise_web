import { redirect } from "next/navigation";

import { requireOrgAccess } from "@/lib/auth-helpers";
import { isHostOrgsEnabled } from "@/lib/enterprise/feature-flag";

import { readOrgExperts } from "../offerings-access";
import { AddOffering } from "./AddOffering";

export default async function NewOrgOfferingChoicePage({
  params,
}: Readonly<{ params: Promise<{ orgId: string }> }>) {
  const { orgId } = await params;
  const access = await requireOrgAccess(orgId, {
    permission: "catalog.manage",
    canHost: true,
    requireActive: true,
  });
  if (access.error) redirect(`/dashboard/organization/${orgId}/catalog`);
  return (
    <AddOffering
      orgId={orgId}
      orgName={access.org.name}
      experts={await readOrgExperts(orgId)}
      sellsProducts={isHostOrgsEnabled()}
    />
  );
}
