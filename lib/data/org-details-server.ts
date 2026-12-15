import prisma from "@/lib/prisma";
import { requireOrgAccess } from "@/lib/auth-helpers";
import {
  flattenOrgDetails,
  type OrgDetailsResponse,
} from "@/types/org-details";
import { orgDetailsInclude } from "@/lib/data/org-details-include";

/**
 * Server-side org details, shaped exactly like what the client caches.
 *
 * Exists so app/dashboard/organization/[orgId]/layout.tsx can SEED
 * `orgDetailsQueryKey(orgId)`. Without that seed `useOrgRole` reads
 * `data?.membership.role ?? "MEMBER"` during SSR, fails closed, and ~15
 * components under the org tree hit `if (!allowed) return null` — so the org
 * dashboard emits no markup at all, and the prefetches already written in
 * analytics/page.tsx and members/page.tsx are dead on arrival behind that gate.
 *
 * Returns null rather than throwing when the viewer lacks access: a failed seed
 * must degrade to the client fetch, never 500 the route. Authorization is NOT
 * skipped — requireOrgAccess runs exactly as the API route runs it.
 */
export async function getOrgDetailsForSeed(
  orgId: string,
): Promise<OrgDetailsResponse | null> {
  // Same gate as the API route, incl. SUSPENDED (#1527 decision 6); the
  // flatten below keeps only the shell's fields either way.
  const access = await requireOrgAccess(orgId, {
    readOnly: true,
    allowSuspended: true,
  });
  if (access.error) return null;

  const org = await prisma.organization.findUnique({
    where: { id: orgId },
    include: orgDetailsInclude,
    relationLoadStrategy: "join",
  });
  if (!org) return null;

  return flattenOrgDetails({
    organization: org,
    membership: {
      role: access.member.role,
      persona: access.member.persona,
      status: access.member.status,
      expertProfileId: access.member.expertProfileId,
    },
  });
}
