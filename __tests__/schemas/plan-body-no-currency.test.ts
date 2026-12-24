/**
 * Plans are priced in INR paise and no plan row stores a currency, so a plan
 * body carries no `priceCurrency`: a stale client's key is stripped, never stored.
 */
// schemas/plans loads `bad-words` (ESM-only) through utils/contentValidation.
import { describe, expect, it, vi } from "vitest";
vi.mock("../../utils/contentValidation", () => ({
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
import {
  DIGITAL_PRODUCT_DEFAULTS,
  digitalProductFormSchema,
} from "@/components/offerings/editor/adapters";

const plans = {
  consultation: ConsultationPlanSchema,
  mentorship: SubscriptionPlanSchema,
  webinar: WebinarPlanSchema,
  class: ClassPlanSchema,
};

describe.each(Object.entries(plans))("%s plan body", (_kind, schema) => {
  it("strips a stale priceCurrency instead of storing it", () => {
    const parsed = schema.partial().parse({ priceCurrency: "USD" });
    expect(parsed).not.toHaveProperty("priceCurrency");
  });
});

it("the offering editor's digital-product form sends no currency", () => {
  const parsed = digitalProductFormSchema.parse({
    ...DIGITAL_PRODUCT_DEFAULTS,
    title: "Interview prep pack",
    description: "Notes and worked answers for the interview round.",
  });
  expect(parsed).not.toHaveProperty("priceCurrency");
});
