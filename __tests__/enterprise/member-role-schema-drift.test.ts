/**
 * @vitest-environment node
 */

/**
 * The role and persona Zod schemas in org-labels derive from the Prisma enums,
 * so a value added to the schema cannot be missing from a route that parses
 * it. The self-service set is the org-creation wizard's subset.
 */

import { describe, expect, it } from "vitest";
import { OrgRole, Persona } from "@prisma/client";

import {
  MemberRoleSchema,
  PersonaSchema,
  SelfServiceMemberRoleSchema,
} from "@/lib/labels/org-labels";

describe("member-role schema drift", () => {
  it("MemberRoleSchema and PersonaSchema mirror the Prisma enums exactly", () => {
    expect(Object.values(MemberRoleSchema.enum).sort()).toEqual(
      Object.values(OrgRole).sort(),
    );
    expect(Object.values(PersonaSchema.enum).sort()).toEqual(
      Object.values(Persona).sort(),
    );
  });

  it("the self-service set includes BILLING_ADMIN and MEMBER, not SUPPORT", () => {
    expect(SelfServiceMemberRoleSchema.options).toContain("BILLING_ADMIN");
    expect(SelfServiceMemberRoleSchema.options).toContain("MEMBER");
    expect(SelfServiceMemberRoleSchema.options).not.toContain("SUPPORT");
  });
});
