/**
 * @jest-environment node
 *
 * A plan's prerequisites and materials store null for "nothing to say": a blank
 * field from the editor becomes null, an absent field stays absent (a PATCH
 * leaves the column alone), and real text is kept as written.
 */
import {
  ClassPlanSchema,
  ConsultationPlanSchema,
  SubscriptionPlanSchema,
  WebinarPlanSchema,
} from "@/schemas/plans";

// schemas/plans loads the ESM-only bad-words checker; its validations are not under test here.
jest.mock("../../utils/contentValidation", () =>
  jest.requireActual("../fixtures/content-validation-stub"),
);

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
      expect(field.parse("   ")).toBeNull();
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
