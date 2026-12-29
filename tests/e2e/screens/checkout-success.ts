import type { Page } from "@playwright/test";

/** `/checkout/checkout-success`, where a paid order lands. */
export function checkoutSuccessScreen(page: Page) {
  return {
    /** What was bought, once the server knows both the money and the booking. */
    heading: (title: string) =>
      page.getByRole("heading", { level: 1, name: title, exact: true }),
  };
}
