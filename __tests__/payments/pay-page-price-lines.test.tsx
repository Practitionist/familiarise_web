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
  discountCode: "SAVE10",
  codeDiscount: 70_00,
  welcomeDiscount: 20_00,
  credits: 25_22,
  currency: "INR",
  title: "Webinar",
  isSeat: true,
  payBy: null,
}));
vi.mock("@/lib/auth-server", () => ({
  getSession: async () => ({ user: { id: "buyer-1" } }),
}));
vi.mock("@/lib/time/viewer-zone-server", () => ({
  getViewerZone: async () => ({ zone: "Asia/Kolkata", own: true }),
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

it("names each thing taken off between the price and the total, once", async () => {
  const text = await priceText();
  expect(text).toMatch(
    /₹700\.00\s+Discount \(SAVE10\)\s+-₹70\.00\s+Welcome discount\s+-₹20\.00\s+Referral credits\s+-₹25\.22\s+/,
  );
  expect(text).toContain("₹584.78");
  expect(text).not.toContain("Discounts and credits");
});

it("has no such line when nothing was taken off", async () => {
  Object.assign(summary, {
    amount: 826_00,
    taxAmount: 126_00,
    codeDiscount: 0,
    welcomeDiscount: 0,
    credits: 0,
  });
  expect(await priceText()).not.toMatch(/iscount|credits/);
});
