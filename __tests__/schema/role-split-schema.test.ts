import { describe, expect, it } from "vitest";
import { readFileSync } from "fs";
import { join } from "path";
import * as client from "@prisma/client";

const schema = readFileSync(
  join(process.cwd(), "prisma/schema.prisma"),
  "utf8",
);
const checks = readFileSync(
  join(process.cwd(), "prisma/sql/check-constraints.sql"),
  "utf8",
);
const orgMembershipRename = readFileSync(
  join(
    process.cwd(),
    "prisma/migrations/20261212020000_rename_membership_to_org_membership_contract/migration.sql",
  ),
  "utf8",
);

function block(kind: "enum" | "model", name: string): string {
  const match = new RegExp(`^${kind} ${name} \\{([^}]*)\\}`, "m").exec(schema);
  if (!match) throw new Error(`${kind} ${name} not found`);
  return match[1];
}

describe("the role split in the schema", () => {
  it("keeps only platform authority in PlatformRole, defaulting to USER", () => {
    expect(Object.keys(client.PlatformRole).sort()).toEqual(
      ["ADMIN", "ORG_OPERATOR", "STAFF", "USER"].sort(),
    );
    expect(block("model", "User")).toMatch(
      /^\s*role\s+PlatformRole @default\(USER\)/m,
    );
  });

  it("makes OrgRole a ladder with MEMBER at the floor and adds Persona", () => {
    expect(Object.keys(client.OrgRole).sort()).toEqual(
      [
        "BILLING_ADMIN",
        "MAINTAINER",
        "MANAGER",
        "MEMBER",
        "OWNER",
        "SUPPORT",
      ].sort(),
    );
    expect(Object.keys(client.Persona).sort()).toEqual(["EXPERT", "LEARNER"]);
    expect(Object.keys(client.OnboardingPath).sort()).toEqual(
      ["EXPERT", "LEARNER", "ORGANISATION"].sort(),
    );
  });

  it("stores the persona on memberships and invitations, not on the user", () => {
    expect(block("model", "OrgMembership")).toMatch(/^\s*persona\s+Persona\?/m);
    expect(block("model", "Invitation")).toMatch(/^\s*persona\s+Persona\?/m);
    expect(block("model", "OrganizationSSOSettings")).toMatch(
      /defaultPersonaForAutoJoin Persona @default\(LEARNER\)/,
    );
    expect(block("model", "OnboardingDraft")).toMatch(
      /^\s*path OnboardingPath\?/m,
    );
    const user = block("model", "User");
    for (const mirror of [
      "expertProfileId",
      "learnerProfileId",
      "staffProfileId",
      "adminProfileId",
      "orgWorkspaceProfileId",
    ]) {
      expect(user).not.toMatch(new RegExp(`^\\s*${mirror}\\b`, "m"));
    }
  });

  it("has the sidecar refuse a half-linked membership and a MEMBER row or invitation without a persona", () => {
    expect(checks).toMatch(
      /ADD CONSTRAINT "membership_persona_matches_profile"/,
    );
    expect(checks).toMatch(/ADD CONSTRAINT "membership_member_has_persona"/);
    for (const name of [
      "membership_persona_matches_profile",
      "membership_member_has_persona",
    ]) {
      expect(orgMembershipRename).toContain(
        `RENAME CONSTRAINT "${name}" TO "org_${name}"`,
      );
    }
    expect(checks).toMatch(
      /ALTER TABLE "Invitation" ADD CONSTRAINT "invitation_member_has_persona"\s+CHECK \("role" <> 'MEMBER' OR "persona" IS NOT NULL\)/,
    );
  });

  it("restricts deleting a profile a membership holds as its persona", () => {
    const membership = block("model", "OrgMembership");
    for (const relation of ["LearnerOrgMembership", "ExpertOrgMembership"]) {
      expect(membership).toMatch(
        new RegExp(`@relation\\("${relation}"[^)]*onDelete: Restrict\\)`),
      );
    }
  });
});
