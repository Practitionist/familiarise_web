/**
 * Every plan write door prices in INR: its body schema refuses another
 * currency, keeps INR, and defaults an absent one to INR on create.
 */
// schemas/plans loads `bad-words` (ESM-only) through utils/contentValidation.
jest.mock("../../utils/contentValidation", () => ({
  __esModule: true,
  hasDuplicates: () => false,
  isProfanityFree: () => true,
  isMeaningfulText: () => true,
}));

import {
  ClassPlanSchema,
  ConsultationPlanSchema,
  SubscriptionPlanSchema,
  WebinarPlanSchema,
} from "@/schemas/plans";

const plans = {
  consultation: ConsultationPlanSchema,
  subscription: SubscriptionPlanSchema,
  webinar: WebinarPlanSchema,
  class: ClassPlanSchema,
};
const doors = Object.entries(plans).flatMap(([kind, schema]) => [
  { door: `${kind} create`, field: schema.shape.priceCurrency, absent: "INR" },
  {
    door: `${kind} update`,
    field: schema.partial().shape.priceCurrency,
    absent: undefined,
  },
]);

describe.each(doors)("$door", ({ field, absent }) => {
  it.each(["USD", "EUR", "GBP"])(
    "refuses %s, saying prices are in INR",
    (code) => {
      const parsed = field.safeParse(code);
      expect(parsed.success).toBe(false);
      expect(parsed.error?.issues[0]?.message).toBe("Prices are in INR.");
    },
  );

  it("keeps INR and leaves an absent currency to the door's default", () => {
    expect(field.parse("INR")).toBe("INR");
    expect(field.parse(undefined)).toBe(absent);
  });
});
