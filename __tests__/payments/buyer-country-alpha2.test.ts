/**
 * @jest-environment node
 */

/**
 * Both callers of the buyer-country detector store what it returns in a
 * `VarChar(2)` column, so a geo header or profile value that is not an assigned
 * ISO 3166-1 alpha-2 country falls back to India instead of failing the write.
 */

const findUnique = jest.fn();
jest.mock("@/lib/prisma", () => ({
  __esModule: true,
  default: {
    user: { findUnique: (...args: unknown[]) => findUnique(...args) },
  },
}));

import { resolveCheckoutTaxContext } from "@/lib/payments/tax/checkout-context";
import { deriveDigitalProductChargeForBuyer } from "@/lib/payments/pricing/digital-product-price";

const checkoutCountry = (
  cfIpCountry: string,
  country: string | null = null,
) => {
  findUnique.mockResolvedValueOnce({ country, learnerProfile: null });
  return resolveCheckoutTaxContext({
    userId: "buyer",
    headers: new Headers({ "cf-ipcountry": cfIpCountry }),
  }).then((context) => context.buyerCountry);
};

describe("checkout: the geo header", () => {
  it.each([
    ["IND", "IN"],
    ["XX", "IN"],
    ["T1", "IN"],
    ["EU", "IN"],
    ["ZZ", "IN"],
    ["", "IN"],
    [" us ", "US"],
    ["gb", "GB"],
  ])("%j is stored as %s", async (header, stored) => {
    await expect(checkoutCountry(header)).resolves.toBe(stored);
  });

  it("an invalid profile country does not hide a valid header", async () => {
    await expect(checkoutCountry("DE", "U1")).resolves.toBe("DE");
  });
});

describe("digital product purchase: the profile country", () => {
  it.each([
    ["IN", "IN"],
    ["us", "US"],
    ["QZ", "IN"],
    ["1A", "IN"],
  ])("%j is stored as %s", async (country, stored) => {
    findUnique.mockResolvedValueOnce({ country });
    const { buyerCountry } = await deriveDigitalProductChargeForBuyer({
      pricePaise: 10_000,
      buyerId: "buyer",
    });
    expect(buyerCountry).toBe(stored);
  });
});
