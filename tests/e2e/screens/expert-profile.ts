import type { Page } from "@playwright/test";

/** `/explore/experts/<id>`: the expert's own words, the booking card and its dialog. */
export function expertProfileScreen(page: Page) {
  const card = page.getByRole("complementary", { name: "Book a session" });
  const dialogFor = (planTitle: string) =>
    page.getByRole("dialog", { name: `Book ${planTitle}` });
  const times = page.getByRole("dialog").getByRole("region", { name: "Times" });
  // The second one of the month shown, so it is always more than a week away.
  const day = (weekday: string) =>
    page
      .getByRole("dialog")
      .getByRole("button", { name: new RegExp(String.raw`^${weekday}\b`) })
      .nth(1);
  const trialDialog = (expertName: string) =>
    page.getByRole("dialog", { name: `Book a trial with ${expertName}` });
  /** Opens the plan's row when it is closed, and chooses it unless it is the chosen one. */
  async function choosePlan(planTitle: string) {
    const title = page.getByRole("heading", {
      level: 3,
      name: planTitle,
      exact: true,
    });
    const row = page
      .getByRole("region", { name: "Plans" })
      .locator("details")
      .filter({ has: title });
    if ((await row.getAttribute("open")) === null) {
      await row.getByRole("heading", { level: 3 }).click();
    }
    await row.getByRole("button", { name: /^(Choose|Chosen) / }).click();
    await row.getByRole("button", { name: /^Chosen / }).waitFor();
  }
  /** Opens the plan's date and time dialog on next month. */
  async function openNextMonth(planTitle: string) {
    await choosePlan(planTitle);
    await card
      .getByRole("button", { name: /^(Book now|Request to book)$/ })
      .click();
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
    /** The card's trial button, and the one in the mentorship's start-date step. */
    trialOffers: page.getByRole("button", { name: /^Book trial \(/ }),
    trialTaken: card.getByRole("button", { name: "Trial already requested" }),
    /** Books the mentorship's free trial at the first free time next month. */
    async bookFreeTrial(expertName: string) {
      await card.getByRole("button", { name: /^Book trial \(Free/ }).click();
      const dialog = trialDialog(expertName);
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
        .getByRole("button", { name: "Book trial", exact: true })
        .click();
    },
    // Read inside the dialog: the toast says "Trial booked" too.
    trialBooked: (expertName: string) =>
      trialDialog(expertName).getByRole("heading", { name: "Trial booked" }),
    async startMentorship() {
      await card.getByRole("button", { name: "Start mentorship" }).click();
    },
    startDateNext: page
      .getByRole("dialog", { name: "When do you want to start?" })
      .getByRole("button", { name: "Next", exact: true }),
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
