/**
 * @vitest-environment node
 */
import { describe, expect, it } from "vitest";
import { CreateOrganizationPayloadSchema } from "@/schemas/organizations";
import { PersonalInfoAndRoleSchema } from "@/schemas/user";
import { OnboardingBaseSchema } from "@/utils/onboarding";

const address = (length: number) => `${"a".repeat(length - 13)}@example.test`;

describe("accepted column limits are refused as a 400 before the database sees them", () => {
  it("an e-mail longer than 320 characters", () => {
    expect(address(320)).toHaveLength(320);
    const org = { name: "Acme", canSponsor: true, canHost: false };
    expect(
      CreateOrganizationPayloadSchema.safeParse({
        ...org,
        billingEmail: address(320),
      }).success,
    ).toBe(true);
    expect(
      CreateOrganizationPayloadSchema.safeParse({
        ...org,
        billingEmail: address(321),
      }).success,
    ).toBe(false);
    expect(
      PersonalInfoAndRoleSchema.shape.email.safeParse(address(321)).success,
    ).toBe(false);
    expect(
      OnboardingBaseSchema.shape.email.safeParse(address(321)).success,
    ).toBe(false);
    expect(
      OnboardingBaseSchema.shape.email.safeParse(address(320)).success,
    ).toBe(true);
  });

  it("a time zone longer than 64 characters", () => {
    expect(
      OnboardingBaseSchema.shape.timezone.safeParse("Asia/Kolkata").success,
    ).toBe(true);
    expect(
      OnboardingBaseSchema.shape.timezone.safeParse("a".repeat(65)).success,
    ).toBe(false);
  });
});
