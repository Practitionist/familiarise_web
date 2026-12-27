import { notFound } from "next/navigation";
import { requireOrgAccess } from "@/lib/auth-helpers";
import { EvidenceInbox } from "@/components/support/EvidenceInbox";
export default async function EvidencePage({
  params,
}: Readonly<{ params: Promise<{ orgId: string }> }>) {
  const { orgId } = await params;
  const access = await requireOrgAccess(orgId, { readOnly: true });
  if (access.error) notFound();
  return (
    <EvidenceInbox
      organizationId={orgId}
      detailBase={`/dashboard/organization/${orgId}/support/evidence`}
    />
  );
}
