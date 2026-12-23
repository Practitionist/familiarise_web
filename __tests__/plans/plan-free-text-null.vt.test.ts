/**
 * @vitest-environment node
 *
 * A plan's prerequisites and materials store null for "nothing to say": a blank
 * field from the editor becomes null, an absent field stays absent (a PATCH
 * leaves the column alone), and real text is kept as written.
 */
import { describe, expect, it, vi } from "vitest";
import {
  ClassPlanSchema,
  ConsultationPlanSchema,
  SubscriptionPlanSchema,
  WebinarPlanSchema,
} from "@/schemas/plans";

// Only the ESM-only word list is stubbed: the gibberish check, which refuses blank text, is real.
vi.mock("bad-words", () => ({
  Filter: class {
    addWords() {}
    isProfane() {
      return false;
    }
  },
}));

describe.each([
  ["consultation", ConsultationPlanSchema],
  ["mentorship", SubscriptionPlanSchema],
  ["webinar", WebinarPlanSchema],
  ["class", ClassPlanSchema],
])("the %s plan's free text", (_name, schema) => {
  it.each(["prerequisites", "materialProvided"] as const)(
    "%s: blank is null, absent is absent, text is kept",
    (key) => {
      const field = schema.shape[key];
      expect(field.parse("")).toBeNull();
      expect(field.parse(" ")).toBeNull();
      expect(field.parse("    ")).toBeNull();
      expect(field.parse("\t\n")).toBeNull();
      expect(field.parse(null)).toBeNull();
      expect(field.parse(" None ")).toBeNull();
      expect(field.parse(undefined)).toBeUndefined();
      expect(field.parse("Comfortable with SQL joins")).toBe(
        "Comfortable with SQL joins",
      );
      expect(field.parse("None — come with a question")).toBe(
        "None — come with a question",
      );
    },
  );
});
