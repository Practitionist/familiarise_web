import { notFound } from "next/navigation";

import { requireBackofficePage } from "@/lib/auth-guard";
import { readOrgDetail } from "@/lib/backoffice/org-detail";
import { OrgDetailClient } from "./OrgDetailClient";

/** One organisation: its header and Overview, with a tab per list. */
export default async function BackofficeOrgDetailPage({
  params,
}: Readonly<{ params: Promise<{ tree: string; orgId: string }> }>) {
  const { tree, orgId } = await params;
  await requireBackofficePage("organizations.manage", tree);
  const org = await readOrgDetail(orgId);
  if (!org) notFound();
  return <OrgDetailClient org={org} />;
}
