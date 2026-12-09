/**
 * @jest-environment node
 *
 * Every phone column holds E.164, normalised by `schemas/phone.ts` at each
 * writer's own Zod schema: an Indian mobile in any common spelling becomes
 * `+91…`, an international number keeps its `+`, a blank field is absent, and
 * anything else is refused before it reaches the 16-character column.
 */
import { e164PhoneSchema, optionalE164PhoneSchema } from "@/schemas/phone";
import { PersonalInfoAndRoleSchema } from "@/schemas/user";
import {
  OnboardingBaseSchema,
  OrgOnboardingSchema,
  PersonalInfoAndRoleFormSchema,
} from "@/utils/onboarding";

// schemas/user and utils/onboarding load the ESM-only bad-words checker; it is not under test here.
jest.mock("../../utils/contentValidation", () =>
  jest.requireActual("../fixtures/content-validation-stub"),
);

describe("e164PhoneSchema", () => {
  it.each([
    ["098765 43210", "+919876543210"],
    ["9876543210", "+919876543210"],
    ["+91 98765-43210", "+919876543210"],
    ["(91) 98765 43210", "+919876543210"],
    ["+44 20 7946 0958", "+442079460958"],
  ])("normalises %s to %s", (input, stored) => {
    expect(e164PhoneSchema.parse(input)).toBe(stored);
  });

  it.each([
    "12345",
    "9999999999",
    "+0123456789",
    "call me",
    "+1234567890123456",
  ])("refuses %s", (input) => {
    expect(e164PhoneSchema.safeParse(input).success).toBe(false);
  });

  it("never yields more than the column's 16 characters", () => {
    expect(e164PhoneSchema.parse("+123456789012345")).toHaveLength(16);
  });
});

describe("each User.phone writer normalises through the helper", () => {
  it.each([
    [
      "schemas/user PersonalInfoAndRoleSchema",
      PersonalInfoAndRoleSchema.shape.phone,
    ],
    ["onboarding submit", OnboardingBaseSchema.shape.phone],
    ["onboarding form", PersonalInfoAndRoleFormSchema.shape.phone],
    ["organisation onboarding", OrgOnboardingSchema.shape.phone],
  ])("%s", (_writer, phone) => {
    expect(phone.parse("098765 43210")).toBe("+919876543210");
    expect(phone.parse("")).toBeUndefined();
    expect(phone.parse(undefined)).toBeUndefined();
    expect(phone.safeParse("12345").success).toBe(false);
  });

  it("the optional helper reads blank and null as absent", () => {
    expect(optionalE164PhoneSchema.parse("   ")).toBeUndefined();
    expect(optionalE164PhoneSchema.parse(null)).toBeUndefined();
  });
});
