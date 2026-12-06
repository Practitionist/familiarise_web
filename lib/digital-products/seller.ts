import type { Prisma } from "@prisma/client";

import {
  hasAnyOrgPermission,
  rolesWithOrgPermission,
} from "@/lib/auth/org-permissions";
import { isHostOrgsEnabled } from "@/lib/enterprise/feature-flag";
import type { PrismaLike } from "@/lib/prisma";

/** An organisation that may sell: ACTIVE and hosting. */
export const SELLING_ORGANIZATION_WHERE = {
  status: "ACTIVE",
  canHost: true,
} as const satisfies Prisma.OrganizationWhereInput;

/**
 * Who may sell a product right now: any consultant owner, or an owning
 * organisation that is ACTIVE and hosts, while hosting organisations are enabled.
 */
export function sellingOwnerWhere(): Prisma.DigitalProductWhereInput {
  const consultantOwned = { consultantProfileId: { not: null } };
  if (!isHostOrgsEnabled()) return consultantOwned;
  return {
    OR: [consultantOwned, { organization: { ...SELLING_ORGANIZATION_WHERE } }],
  };
}

/** Whether the organisation may sell its products now (the same rule as `sellingOwnerWhere`). */
export function organizationCanSell(
  org: { status: string; canHost: boolean } | null,
): boolean {
  return (
    isHostOrgsEnabled() && org?.status === "ACTIVE" && org.canHost === true
  );
}

/** Whether the user holds `catalog.manage` through an ACTIVE membership of the organisation. */
export async function isOrgCatalogManager(
  db: Pick<PrismaLike, "membership">,
  userId: string,
  organizationId: string,
): Promise<boolean> {
  const member = await db.membership.findUnique({
    where: { userId_organizationId: { userId, organizationId } },
    select: { status: true, role: true },
  });
  return (
    member?.status === "ACTIVE" &&
    hasAnyOrgPermission(member.role, "catalog.manage")
  );
}

/** The seller's name as a buyer reads it. */
export function sellerLabel(seller: {
  kind: "expert" | "organization";
  name: string | null;
}): string {
  return (
    seller.name ?? (seller.kind === "organization" ? "Organisation" : "Expert")
  );
}

/**
 * A listing its own seller may open off sale: published or archived and never
 * taken down, owned by the viewer's expert profile or by an organisation where
 * they hold `catalog.manage` through an ACTIVE membership (`isOrgCatalogManager`).
 */
export function sellerOpensProductWhere(
  viewerId: string,
): Prisma.DigitalProductWhereInput {
  return {
    status: { in: ["PUBLISHED", "ARCHIVED"] },
    takenDownAt: null,
    OR: [
      { consultantProfile: { userId: viewerId } },
      {
        consultantProfileId: null,
        organization: {
          memberships: {
            some: {
              userId: viewerId,
              status: "ACTIVE",
              role: { in: rolesWithOrgPermission("catalog.manage") },
            },
          },
        },
      },
    ],
  };
}
