import type { Page } from "@playwright/test";

/** `/dashboard/overage`: sessions that went past what a program covers. */
export function extraSessionsScreen(page: Page) {
  return {
    heading: page.getByRole("heading", { name: "Extra sessions to pay for" }),
    charge: (organisation: string) =>
      page.getByRole("listitem").filter({ hasText: organisation }),
    async pay(organisation: string) {
      await page
        .getByRole("listitem")
        .filter({ hasText: organisation })
        .getByRole("button", { name: "Pay", exact: true })
        .click();
    },
    // It says "confirmed" or "no longer owe", whichever of its two checks answers first.
    settledNotice: page
      .getByRole("status")
      .filter({ hasText: /^(Payment confirmed|You no longer owe this)/ }),
    nothingToPay: page.getByText("Nothing to pay", { exact: true }),
  };
}
