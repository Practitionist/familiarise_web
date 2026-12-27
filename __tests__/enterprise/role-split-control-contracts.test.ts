/**
 * @vitest-environment node
 */
import { describe, expect, it, vi } from "vitest";
import { invitationBody } from "@/app/dashboard/organization/[orgId]/members/AddPeopleDialog";
import {
  CreateInvitationPayloadSchema,
  PatchSsoSettingsPayloadSchema,
  UpdateMemberPayloadSchema,
} from "@/schemas/organizations";
import {
  OnboardingDataSchema,
  PersonalInfoAndRoleFormSchema,
} from "@/utils/onboarding";

vi.mock("@/lib/auth/identity-header", () => ({
  fetchWithIdentity: vi.fn(),
}));

describe("controls send what the routes parse", () => {
  it("the invite dialog's MEMBER body carries the persona the route requires", () => {
    const parsed = CreateInvitationPayloadSchema.parse(
      invitationBody(" priya@wipro.test ", "MEMBER", "LEARNER"),
    );
    expect(parsed).toMatchObject({
      email: "priya@wipro.test",
      role: "MEMBER",
      persona: "LEARNER",
      expiresInDays: 14,
    });
  });

  it("the invitation route refuses { role: MEMBER } without a persona", () => {
    const result = CreateInvitationPayloadSchema.safeParse(
      invitationBody("x@wipro.test", "MEMBER", null),
    );
    expect(result.success).toBe(false);
    expect(result.error?.issues[0]?.path).toEqual(["persona"]);
  });

  it("an operator rung may be invited with no persona", () => {
    expect(
      CreateInvitationPayloadSchema.parse(
        invitationBody("m@wipro.test", "MANAGER", null),
      ).persona,
    ).toBeNull();
  });

  it("the member edit sends a persona, and null removes it", () => {
    expect(
      UpdateMemberPayloadSchema.parse({ role: "OWNER", persona: null }),
    ).toEqual({ role: "OWNER", persona: null });
    expect(
      UpdateMemberPayloadSchema.safeParse({ role: "EXPERT" }).success,
    ).toBe(false);
  });

  it("the SSO settings send the persona key, locked to LEARNER", () => {
    expect(
      PatchSsoSettingsPayloadSchema.parse({
        defaultPersonaForAutoJoin: "LEARNER",
      }),
    ).toEqual({ defaultPersonaForAutoJoin: "LEARNER" });
    expect(
      PatchSsoSettingsPayloadSchema.safeParse({
        defaultPersonaForAutoJoin: "EXPERT",
      }).success,
    ).toBe(false);
  });

  it("the onboarding picker sends a path, never a role", () => {
    const step0 = PersonalInfoAndRoleFormSchema.shape;
    expect(Object.keys(step0)).toContain("path");
    expect(Object.keys(step0)).not.toContain("role");
    expect(step0.path.safeParse("ORGANISATION").success).toBe(true);
    expect(step0.path.safeParse("CONSULTANT").success).toBe(false);
    expect(
      OnboardingDataSchema.options.map((o) => o.shape.path.value).sort(),
    ).toEqual(["EXPERT", "LEARNER"]);
  });
});
