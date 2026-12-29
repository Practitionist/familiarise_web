import { describe, expect, it } from "vitest";
import { DisplayNameSchema } from "@/schemas/auth";

describe("DisplayNameSchema", () => {
  it.each([
    ["Dr.Meera Iyer", "Dr. Meera Iyer"],
    ["A.P.J.Abdul Kalam", "A.P.J. Abdul Kalam"],
    ["K.Raman", "K. Raman"],
    ["Capt.Singh", "Capt. Singh"],
    [`K.${"r".repeat(77)}`, `K. ${"r".repeat(77)}`],
    ["  Asha Rao ", "Asha Rao"],
    ["Asha R.", "Asha R."],
    // A zero-width joiner in Devanagari and Malayalam.
    ["र\u094D\u200Dयाम", "र\u094D\u200Dयाम"],
    ["അവന\u0D4D\u200D", "അവന\u0D4D\u200D"],
  ])("accepts %j", (name, stored) => {
    expect(DisplayNameSchema.parse(name)).toBe(stored);
    expect(DisplayNameSchema.parse(stored)).toBe(stored);
  });

  it.each([
    "evil.example",
    "Dr.evil.example",
    "www.evil",
    "As\u200Dha",
    "Asha\u202eRao",
    "9876543210",
    `K.${"r".repeat(78)}`,
    "",
  ])("refuses %j", (name) => {
    expect(DisplayNameSchema.safeParse(name).success).toBe(false);
  });
});
