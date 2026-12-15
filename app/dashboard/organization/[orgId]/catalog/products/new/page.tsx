import { redirect } from "next/navigation";

import { requireOrgAccess } from "@/lib/auth-helpers";
import { isHostOrgsEnabled } from "@/lib/enterprise/feature-flag";
import { DashboardContent } from "@/components/dashboard/PageScaffold";
import { DashboardErrorBoundary } from "@/components/DashboardErrorBoundary";
import { DigitalProductEditorContainer } from "@/components/offerings/editor/DigitalProductEditorContainer";

/** A new product the organisation owns: the create route's own gates, checked before the editor opens. */
export default async function NewOrgProductPage({
  params,
}: Readonly<{ params: Promise<{ orgId: string }> }>) {
  const { orgId } = await params;
  const access = await requireOrgAccess(orgId, {
    permission: "catalog.manage",
    canHost: true,
    requireActive: true,
  });
  if (access.error || !isHostOrgsEnabled()) {
    redirect(`/dashboard/organization/${orgId}/catalog`);
  }

  return (
    <DashboardContent className="content-flush-bottom flex flex-1 flex-col">
      <DashboardErrorBoundary>
        <DigitalProductEditorContainer home={{ kind: "organization", orgId }} />
      </DashboardErrorBoundary>
    </DashboardContent>
  );
}
