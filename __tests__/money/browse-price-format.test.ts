/**
 * A browse price drops a zero paise fraction and never rounds; a money
 * statement keeps two decimals.
 */
import { expect, it } from "vitest";
import {
  formatCurrencyAmount,
  formatCurrencyAmountDroppingZeroFraction,
} from "@/utils/formatting";

it.each([
  [150_000, "₹1,500"],
  [149_950, "₹1,499.50"],
  [10_000_000, "₹1,00,000"],
  [1, "₹0.01"],
])("a browse price of %i paise reads %s", (paise, text) => {
  expect(formatCurrencyAmountDroppingZeroFraction(paise, "INR")).toBe(text);
});

it("a money statement keeps two decimals on a whole-rupee amount", () => {
  expect(formatCurrencyAmount(150_000, "INR")).toBe("₹1,500.00");
});
