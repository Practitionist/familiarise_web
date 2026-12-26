/** How the Members pages name a membership. */
import type { OrgRole, Persona } from "@prisma/client";

import { MEMBER_ROLE_LABEL } from "@/lib/labels/org-labels";

export const TAKES_PART: Record<Persona, string> = {
  LEARNER: "Learns",
  EXPERT: "Teaches",
};

export function roleWords(role: OrgRole, persona: Persona | null): string {
  if (persona === null) return MEMBER_ROLE_LABEL[role];
  const does = TAKES_PART[persona].toLowerCase();
  return role === "MEMBER"
    ? `Member who ${does}`
    : `${MEMBER_ROLE_LABEL[role]} · ${does}`;
}

/** Roles only an owner gives, takes away or removes. */
export const OWNER_ONLY_ROLES: ReadonlySet<OrgRole> = new Set([
  "OWNER",
  "MAINTAINER",
  "BILLING_ADMIN",
]);
