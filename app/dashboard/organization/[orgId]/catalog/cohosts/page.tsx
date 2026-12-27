import { notFound } from "next/navigation";

import { DashboardContent } from "@/components/dashboard/PageScaffold";
import { requireOrgAccess } from "@/lib/auth-helpers";
import { isHostOrgsEnabled } from "@/lib/enterprise/feature-flag";

import { OfferingsHeader } from "../OfferingsHeader";
import { CoHosts } from "./CoHosts";

/** Offerings › Co-hosts: every webinar and class the organisation hosts that more than one person gives. */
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
      <OfferingsHeader
        orgId={orgId}
        current="cohosts"
        canAdd
        sellsProducts={isHostOrgsEnabled()}
      />
      <DashboardContent>
        <CoHosts orgId={orgId} />
      </DashboardContent>
    </>
  );
}
