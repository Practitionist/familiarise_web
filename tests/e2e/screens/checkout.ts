import type { Page } from "@playwright/test";

/** `/checkout/plans/<kind>/<planId>`: the summary before money moves. */
export function checkoutScreen(page: Page) {
  return {
    summary: page.getByRole("region", { name: "Consultation Pricing" }),
    classSummary: page.getByRole("region", { name: "Class Pricing" }),
    planTitle: (title: string) =>
      page.getByText(title, { exact: true }).first(),
    payButton: page.getByRole("button", { name: "Pay with Razorpay" }),
    /** A free order has one button and no gateway. */
    async confirmFreeBooking() {
      await page.getByRole("button", { name: "Confirm booking" }).click();
    },
  };
}
