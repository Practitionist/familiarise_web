/**
 * @vitest-environment node
 *
 * Every phone column holds E.164, normalised by `schemas/phone.ts` at each
 * writer's own Zod schema: an Indian mobile in any common spelling becomes
 * `+91…`, an international number keeps its `+`, a blank field is absent, and
 * anything else is refused before it reaches the 16-character column.
 */
import { describe, expect, it, vi } from "vitest";
import { e164PhoneSchema, optionalE164PhoneSchema } from "@/schemas/phone";
import { PersonalInfoAndRoleSchema } from "@/schemas/user";
import {
  OnboardingBaseSchema,
  OrgOnboardingSchema,
  PersonalInfoAndRoleFormSchema,
} from "@/utils/onboarding";

// schemas/user and utils/onboarding load the ESM-only bad-words checker; it is not under test here.
vi.mock(
  "../../utils/contentValidation",
  async () =>
    await vi.importActual<
      typeof import("../fixtures/content-validation-stub.vt")
    >("../fixtures/content-validation-stub.vt"),
);

describe("e164PhoneSchema", () => {
  it.each([
    ["098765 43210", "+919876543210"],
    ["9876543210", "+919876543210"],
    ["+91 98765-43210", "+919876543210"],
    ["(91) 98765 43210", "+919876543210"],
    ["+44 20 7946 0958", "+442079460958"],
    ["011 2345 6789", "+911123456789"],
    ["+91 (0)11 2345 6789", "+911123456789"],
    ["+91 098765 43210", "+919876543210"],
    ["(0)98765 43210", "+919876543210"],
    ["0091 98765 43210", "+919876543210"],
    ["00 44 20 7946 0958", "+442079460958"],
    ["+44 (0)20 7946 0958", "+442079460958"],
    ["0044(0)20 7946 0958", "+442079460958"],
    ["+1 (415) 555-0132", "+14155550132"],
    ["+1.415.555.0132", "+14155550132"],
    // Italy dials the leading zero from abroad, so it is part of the number.
    ["+39 06 6988 2800", "+390669882800"],
  ])("normalises %s to %s", (input, stored) => {
    expect(e164PhoneSchema.parse(input)).toBe(stored);
  });

  it.each([
    "12345",
    "9999999999",
    "+0123456789",
    "call me",
    "+1234567890123456",
    // A trunk zero or a bracketed zero that does not say which digits are dialled.
    "+44 020 7946 0958",
    "+44 20 (0)7946 0958",
    "+39 (0)6 6988 2800",
    // Ten digits that are not an Indian mobile, and a double zero before ten digits.
    "4155550132",
    "1123456789",
    "0098765 43210",
    // Another country's exit code, and an Indian number of the wrong length.
    "011 44 20 7946 0958",
    "+91 98765 4321",
    "+91 98765 432101",
    "98765 43210 / 98765 43211",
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
    expect(phone.parse("011 2345 6789")).toBe("+911123456789");
    expect(phone.parse("00 44 20 7946 0958")).toBe("+442079460958");
    expect(phone.parse("+44 (0)20 7946 0958")).toBe("+442079460958");
    expect(phone.parse("")).toBeUndefined();
    expect(phone.parse(undefined)).toBeUndefined();
    expect(phone.safeParse("12345").success).toBe(false);
  });

  it("the optional helper reads blank and null as absent", () => {
    expect(optionalE164PhoneSchema.parse("   ")).toBeUndefined();
    expect(optionalE164PhoneSchema.parse(null)).toBeUndefined();
  });
});
