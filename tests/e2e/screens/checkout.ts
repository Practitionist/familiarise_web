import type { Page } from "@playwright/test";

/** `/checkout/plans/<kind>/<planId>`: the summary before money moves. */
export function checkoutScreen(page: Page) {
  return {
    summary: page.getByRole("region", { name: "Consultation pricing" }),
    classSummary: page.getByRole("region", { name: "Class pricing" }),
    classDetails: page.getByRole("region", { name: "Class details" }),
    planTitle: (title: string) =>
      page.getByText(title, { exact: true }).first(),
    payButton: page.getByRole("button", { name: /^Pay ₹/ }),
    /** A paid order needs the buyer's state, which the receipt prints. */
    async chooseBillingState(state: string) {
      await page.getByRole("combobox", { name: /^Billing state/ }).click();
      await page.getByRole("option", { name: state, exact: true }).click();
    },
    /** The gateway's own window, once the order exists. */
    gatewaySheet: page.getByRole("dialog", { name: "Razorpay" }),
    /** A free order has one button and no gateway. */
    async confirmFreeBooking() {
      await page.getByRole("button", { name: "Confirm booking" }).click();
    },
  };
}
