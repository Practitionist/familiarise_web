import type { Page } from "@playwright/test";

/** `/explore/experts/<id>`: the booking card and its date, time and review dialog. */
export function expertProfileScreen(page: Page) {
  const card = page.getByRole("region", { name: "Book a Session" });
  return {
    heading: (name: string) =>
      page.getByRole("heading", { level: 1, name, exact: true }),
    /** Picks a free time next month, so the booking is always days away, and goes on to pay. */
    async bookFirstFreeTime(planTitle: string) {
      await card.getByRole("tab", { name: planTitle }).click();
      await card.getByRole("button", { name: "Book Now" }).click();
      const dialog = page.getByRole("dialog", { name: `Book ${planTitle}` });
      await dialog.getByRole("button", { name: "Next month" }).click();
      await dialog
        .getByRole("button", { name: /has free times/ })
        .first()
        .click();
      await dialog
        .getByRole("region", { name: "Times" })
        .getByRole("button", { name: /, free$/ })
        .first()
        .click();
      await dialog
        .getByRole("button", { name: "Continue", exact: true })
        .click();
      await dialog
        .getByRole("button", { name: "Continue to Checkout" })
        .click();
    },
  };
}
