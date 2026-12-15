import { DisputeDetailPage } from "@/components/dashboard/shared/DisputeDetailPage";
import { requireBackofficePage } from "@/lib/auth-guard";
import { countActiveAdmins } from "@/lib/backoffice/ops-proposals";
import prisma from "@/lib/prisma";

export default async function BackofficeDisputeDetailPage({
  params,
}: Readonly<{ params: Promise<{ tree: string; disputeId: string }> }>) {
  const { tree, disputeId } = await params;
  // Page-level back-office gate (C5): sidebar hiding is not access control.
  await requireBackofficePage("disputes.read", tree);
  // An owner only means something once a second admin exists to share disputes with.
  const showOwner = (await countActiveAdmins(prisma)) >= 2;
  return (
    <DisputeDetailPage
      disputeId={disputeId}
      apiEndpoint="/api/admin/disputes"
      showOwner={showOwner}
    />
  );
}
