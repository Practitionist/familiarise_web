/**
 * What the Activity log's Who and Action filters offer: only the people and
 * actions found in the rows this role reads.
 */
import type { Prisma } from "@prisma/client";

import prisma from "@/lib/prisma";
import { isId } from "@/schemas/common/id";

import { PLATFORM_ACTOR, PLATFORM_ACTOR_PREFIX } from "./audit-visibility";

export async function auditFilterOptions(
  orgId: string,
  rowScope: Prisma.OrgAuditLogWhereInput,
) {
  const where = { organizationId: orgId, AND: [rowScope] };
  const [actors, actions] = await Promise.all([
    prisma.orgAuditLog.groupBy({ by: ["actorOrgMembershipId"], where }),
    prisma.orgAuditLog.groupBy({ by: ["category", "action"], where }),
  ]);
  const ids = actors.flatMap((a) => a.actorOrgMembershipId ?? []);
  const members = await prisma.orgMembership.findMany({
    where: { id: { in: ids.filter(isId) }, organizationId: orgId },
    select: { id: true, user: { select: { name: true, email: true } } },
  });
  const people = members
    .map((m) => ({ id: m.id, name: m.user.name ?? m.user.email }))
    .sort((a, b) => a.name.localeCompare(b.name));
  if (ids.some((id) => id.startsWith(PLATFORM_ACTOR_PREFIX))) {
    people.push({ id: PLATFORM_ACTOR, name: "Familiarise" });
  }
  return { people, actions };
}
