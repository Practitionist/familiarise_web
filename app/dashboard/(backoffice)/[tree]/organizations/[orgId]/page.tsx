import { notFound } from "next/navigation";

import { requireBackofficePage } from "@/lib/auth-guard";
import { readOrgDetail } from "@/lib/backoffice/org-detail";
import { isId } from "@/schemas/common/id";
import { OrgDetailClient } from "./OrgDetailClient";

/** One organisation: its header and Overview, with a tab per list; an id that names no organisation is the tree's not-found. */
export default async function BackofficeOrgDetailPage({
  params,
}: Readonly<{ params: Promise<{ tree: string; orgId: string }> }>) {
  const { tree, orgId } = await params;
  await requireBackofficePage("organizations.manage", tree);
  if (!isId(orgId)) notFound();
  const org = await readOrgDetail(orgId);
  if (!org) notFound();
  return <OrgDetailClient org={org} />;
}
