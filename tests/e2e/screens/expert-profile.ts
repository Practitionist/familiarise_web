import type { Page } from "@playwright/test";

/** `/explore/experts/<id>`: the booking card and its date, time and review dialog. */
export function expertProfileScreen(page: Page) {
  const card = page.getByRole("region", { name: "Book a Session" });
  async function book(planTitle: string, day: "first" | "last") {
    await card.getByRole("tab", { name: planTitle }).click();
    await card.getByRole("button", { name: "Book Now" }).click();
    const dialog = page.getByRole("dialog", { name: `Book ${planTitle}` });
    await dialog.getByRole("button", { name: "Next month" }).click();
    const freeDays = dialog.getByRole("button", { name: /has free times/ });
    await (day === "first" ? freeDays.first() : freeDays.last()).click();
    await dialog
      .getByRole("region", { name: "Times" })
      .getByRole("button", { name: /, free$/ })
      .first()
      .click();
    await dialog.getByRole("button", { name: "Continue", exact: true }).click();
    await dialog.getByRole("button", { name: "Continue to Checkout" }).click();
  }
  return {
    heading: (name: string) =>
      page.getByRole("heading", { level: 1, name, exact: true }),
    /** Picks a free time next month, so the booking is always days away, and goes on to pay. */
    bookFirstFreeTime: (planTitle: string) => book(planTitle, "first"),
    /** The last free day of next month: still days away when this month ends tonight. */
    bookOnLastFreeDay: (planTitle: string) => book(planTitle, "last"),
  };
}
