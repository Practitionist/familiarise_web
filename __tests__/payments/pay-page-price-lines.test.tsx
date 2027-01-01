/**
 * @vitest-environment node
 */

/** The pay page's lines add up to its total, so a lower total is explained. */

import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";

const summary = vi.hoisted(() => ({
  amount: 584_78,
  taxAmount: 0,
  originalAmount: 700_00,
  currency: "INR",
  description: "Webinar",
  expiresAt: null,
}));
vi.mock("@/lib/auth-server", () => ({
  getSession: async () => ({ user: { id: "buyer-1" } }),
}));
vi.mock("@/lib/payments/pay-page", () => ({
  resolvePayPage: async () => ({ kind: "open", order: {}, summary }),
}));
vi.mock("@/app/checkout/pay/[paymentId]/PayExistingOrder", () => ({
  PayExistingOrder: ({ priceRows }: { priceRows: ReactNode }) => priceRows,
}));

import PayExistingOrderPage from "@/app/checkout/pay/[paymentId]/page";

const priceText = async () =>
  renderToStaticMarkup(
    await PayExistingOrderPage({
      params: Promise.resolve({ paymentId: "pay-1" }),
    }),
  ).replace(/<[^>]*>/g, " ");

it("names what was taken off between the price and the total", async () => {
  const text = await priceText();
  expect(text).toMatch(/₹700\.00\s+Discounts and credits\s+−₹115\.22/);
  expect(text).toContain("₹584.78");
});

it("has no such line when nothing was taken off", async () => {
  Object.assign(summary, { amount: 826_00, taxAmount: 126_00 });
  expect(await priceText()).not.toContain("Discounts and credits");
});
