/** VIDEO exists in the enum, but no create or update can give a product that category. */
import {
  createDigitalProductSchema,
  updateDigitalProductSchema,
} from "../../schemas/digital-products";

const listing = {
  title: "Guide",
  description: "A useful guide.",
  pricePaise: 0,
};

it("refuses VIDEO on create and update, and still takes AUDIO", () => {
  expect(
    createDigitalProductSchema.safeParse({ ...listing, category: "VIDEO" })
      .success,
  ).toBe(false);
  expect(
    updateDigitalProductSchema.safeParse({ category: "VIDEO" }).success,
  ).toBe(false);
  expect(
    createDigitalProductSchema.safeParse({ ...listing, category: "AUDIO" })
      .success,
  ).toBe(true);
  expect(
    updateDigitalProductSchema.safeParse({ category: "AUDIO" }).success,
  ).toBe(true);
});
