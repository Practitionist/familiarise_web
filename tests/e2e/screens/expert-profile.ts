import type { Page } from "@playwright/test";

/** `/explore/experts/<id>`: the expert's own words, the booking card and its dialog. */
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
  /** Takes the day's first free time on next month and opens the review step. */
  async function pickTime(planTitle: string, freeDay: number) {
    await openNextMonth(planTitle);
    const dialog = dialogFor(planTitle);
    await dialog
      .getByRole("button", { name: /has free times/ })
      .nth(freeDay)
      .click();
    await dialog
      .getByRole("region", { name: "Times" })
      .getByRole("button", { name: /, free$/ })
      .first()
      .click();
    await dialog.getByRole("button", { name: "Continue", exact: true }).click();
    return dialog;
  }
  async function book(planTitle: string, freeDay: number) {
    const dialog = await pickTime(planTitle, freeDay);
    await dialog.getByRole("button", { name: "Continue to Checkout" }).click();
  }
  return {
    openNextMonth,
    day,
    /** A headline or summary as the page prints it, whole. */
    says: (words: string) => page.getByText(words, { exact: true }),
    async pickDay(weekday: string) {
      await day(weekday).click();
    },
    /** The picked day's times that can be booked, earliest first. */
    freeTimes: times.getByRole("button", { name: /, free$/ }),
    noFreeTimes: times.getByText("No free times on this day"),
    heading: (name: string) =>
      page.getByRole("heading", { level: 1, name, exact: true }),
    /** Picks a free time next month, so the booking is always days away, and goes on to pay. */
    bookFirstFreeTime: (planTitle: string) => book(planTitle, 0),
    /** The last free day of next month: still days away when this month ends tonight. */
    bookOnLastFreeDay: (planTitle: string) => book(planTitle, -1),
    /** For an expert who takes requests; `freeDay` keeps two requests on different days. */
    async requestTime(planTitle: string, freeDay: number) {
      const dialog = await pickTime(planTitle, freeDay);
      await dialog.getByRole("button", { name: "Request this time" }).click();
    },
    requestSent: (planTitle: string) =>
      dialogFor(planTitle).getByText("Request sent", { exact: true }),
  };
}
