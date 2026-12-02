import { notFound, redirect } from "next/navigation";

import prisma from "@/lib/prisma";
import { requireOrgAccess } from "@/lib/auth-helpers";
import { isHostOrgsEnabled } from "@/lib/enterprise/feature-flag";

import { OrgProductEditor } from "./OrgProductEditor";

/** One of the organisation's products in the shared editor; the product must be this organisation's. */
export default async function OrgProductPage({
  params,
}: Readonly<{ params: Promise<{ orgId: string; productId: string }> }>) {
  const { orgId, productId } = await params;
  const access = await requireOrgAccess(orgId, {
    readOnly: true,
    permission: "catalog.manage",
    canHost: true,
  });
  if (access.error || !isHostOrgsEnabled()) {
    redirect(`/dashboard/organization/${orgId}/catalog`);
  }
  const owned = await prisma.digitalProduct.findFirst({
    where: { id: productId, organizationId: orgId, consultantProfileId: null },
    select: { id: true },
  });
  if (!owned) notFound();

  return <OrgProductEditor orgId={orgId} productId={owned.id} />;
}
