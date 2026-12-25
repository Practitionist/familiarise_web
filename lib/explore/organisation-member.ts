import { hasOrgPermission } from "@/lib/auth/org-permissions";
import type { OrgRole, Persona } from "@prisma/client";

/** Whether this session membership opens its organisation's My Program page: the page's own gate. */
export function canOpenMyProgram(membership: {
  canSponsor: boolean;
  role: OrgRole;
  persona: Persona | null;
}): boolean {
  return (
    membership.canSponsor && hasOrgPermission(membership, "myProgram.read")
  );
}

export const myProgramPath = (organizationId: string) =>
  `/dashboard/organization/${organizationId}/my-program`;
