import type { Page } from "@playwright/test";

/** `/checkout/plans/<kind>/<planId>`: the summary before money moves. */
export function checkoutScreen(page: Page) {
  const gatewaySheet = page.getByRole("dialog", { name: "Razorpay" });
  return {
    summary: page.getByRole("region", { name: "Consultation pricing" }),
    classSummary: page.getByRole("region", { name: "Class pricing" }),
    webinarSummary: page.getByRole("region", { name: "Webinar pricing" }),
    mentorshipSummary: page.getByRole("region", { name: "Mentorship pricing" }),
    classDetails: page.getByRole("region", { name: "Class details" }),
    planTitle: (title: string) =>
      page.getByText(title, { exact: true }).first(),
    payButton: page.getByRole("button", { name: /^Pay ₹/ }),
    /** A paid order needs the buyer's state, which the receipt prints. */
    async chooseBillingState(state: string) {
      await page.getByRole("combobox", { name: /^Billing state/ }).click();
      await page.getByRole("option", { name: state, exact: true }).click();
    },
    /** What the gateway's own window asks for, once the order exists: the order and the amount in paise. */
    gatewayOrder: gatewaySheet.getByText(/^order_/),
    async payInSheet() {
      await gatewaySheet.getByRole("button", { name: "Pay now" }).click();
    },
    /** A member's choice of who pays, once the page knows that the organisation may. */
    async billTo(organisation: string) {
      await page
        .getByRole("button", { name: new RegExp(`^Bill to ${organisation}`) })
        .click();
    },
    paidBy: (organisation: string) => page.getByText(`Paid by ${organisation}`),
    /** What the member owes themself when the booking goes past the program's limit. */
    memberPays: (amount: string) =>
      page.getByText(`You pay ${amount} (incl. GST) of this`),
    /** An organisation's booking has no gateway: the press books it. */
    async bookWith(organisation: string) {
      await page
        .getByRole("button", { name: `Book with ${organisation}` })
        .click();
    },
    /** A free order has one button and no gateway. */
    async confirmFreeBooking() {
      await page.getByRole("button", { name: "Confirm booking" }).click();
    },
  };
}
