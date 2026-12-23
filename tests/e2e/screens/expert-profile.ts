import type { Page } from "@playwright/test";

/** `/explore/experts/<id>`: the booking card and its date, time and review dialog. */
export function expertProfileScreen(page: Page) {
  const card = page.getByRole("region", { name: "Book a Session" });
  const dialogFor = (planTitle: string) =>
    page.getByRole("dialog", { name: `Book ${planTitle}` });
  const times = page.getByRole("dialog").getByRole("region", { name: "Times" });
  // The second one of the month shown, so it is always more than a week away.
  const day = (weekday: string) =>
    page
      .getByRole("dialog")
      .getByRole("button", { name: new RegExp(`^${weekday}\\b`) })
      .nth(1);
  /** Opens the plan's date and time dialog on next month. */
  async function openNextMonth(planTitle: string) {
    await card.getByRole("tab", { name: planTitle }).click();
    await card.getByRole("button", { name: "Book Now" }).click();
    await dialogFor(planTitle)
      .getByRole("button", { name: "Next month" })
      .click();
  }
  async function book(planTitle: string, which: "first" | "last") {
    await openNextMonth(planTitle);
    const dialog = dialogFor(planTitle);
    const freeDays = dialog.getByRole("button", { name: /has free times/ });
    await (which === "first" ? freeDays.first() : freeDays.last()).click();
    await dialog
      .getByRole("region", { name: "Times" })
      .getByRole("button", { name: /, free$/ })
      .first()
      .click();
    await dialog.getByRole("button", { name: "Continue", exact: true }).click();
    await dialog.getByRole("button", { name: "Continue to Checkout" }).click();
  }
  return {
    openNextMonth,
    day,
    async pickDay(weekday: string) {
      await day(weekday).click();
    },
    /** The picked day's times that can be booked, earliest first. */
    freeTimes: times.getByRole("button", { name: /, free$/ }),
    noFreeTimes: times.getByText("No free times on this day"),
    heading: (name: string) =>
      page.getByRole("heading", { level: 1, name, exact: true }),
    /** Picks a free time next month, so the booking is always days away, and goes on to pay. */
    bookFirstFreeTime: (planTitle: string) => book(planTitle, "first"),
    /** The last free day of next month: still days away when this month ends tonight. */
    bookOnLastFreeDay: (planTitle: string) => book(planTitle, "last"),
  };
}
