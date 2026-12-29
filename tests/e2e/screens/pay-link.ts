import type { Page } from "@playwright/test";

/** `/checkout/pay/<paymentId>`: an approved request, waiting for its payment. */
export function payLinkScreen(page: Page) {
  return {
    heading: page.getByRole("heading", {
      level: 1,
      name: "Complete your payment",
    }),
    price: page.getByRole("region", { name: "Price", exact: true }),
  };
}
