/**
 * @vitest-environment node
 */
import { describe, expect, it } from "vitest";
import { CreateContractBodySchema } from "@/schemas/contracts";

const base = { billingAccountId: "ba-1" };

describe("CreateContractBodySchema effective range", () => {
  it("refuses an end before or at the start", () => {
    for (const effectiveTo of [
      "2027-01-01T00:00:00Z",
      "2027-02-01T00:00:00Z",
    ]) {
      const parsed = CreateContractBodySchema.safeParse({
        ...base,
        effectiveFrom: "2027-02-01T00:00:00Z",
        effectiveTo,
      });
      expect(parsed.success).toBe(false);
      const issues = parsed.success ? [] : parsed.error.issues;
      expect(issues[0]?.path).toEqual(["effectiveTo"]);
    }
  });

  it("accepts a later end and an open-ended contract", () => {
    for (const effectiveTo of ["2028-02-01T00:00:00Z", null, undefined]) {
      expect(
        CreateContractBodySchema.safeParse({
          ...base,
          effectiveFrom: "2027-02-01T00:00:00Z",
          effectiveTo,
        }).success,
      ).toBe(true);
    }
  });
});
