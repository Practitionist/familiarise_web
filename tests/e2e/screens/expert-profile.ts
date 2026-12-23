import type { Page } from "@playwright/test";

/** `/explore/experts/<id>`: the booking card and its date, time and review dialog. */
export function expertProfileScreen(page: Page) {
  const card = page.getByRole("region", { name: "Book a Session" });
  const dialogFor = (planTitle: string) =>
    page.getByRole("dialog", { name: `Book ${planTitle}` });
  /** Picks a time next month, so it is always days away, and opens the review step. */
  async function pickTime(planTitle: string, freeDay: number) {
    await card.getByRole("tab", { name: planTitle }).click();
    await card.getByRole("button", { name: "Book Now" }).click();
    const dialog = dialogFor(planTitle);
    await dialog.getByRole("button", { name: "Next month" }).click();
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
  return {
    heading: (name: string) =>
      page.getByRole("heading", { level: 1, name, exact: true }),
    /** Takes the first free time and goes on to pay. */
    async bookFirstFreeTime(planTitle: string) {
      const dialog = await pickTime(planTitle, 0);
      await dialog
        .getByRole("button", { name: "Continue to Checkout" })
        .click();
    },
    /** For an expert who takes requests; `freeDay` keeps two requests on different days. */
    async requestTime(planTitle: string, freeDay: number) {
      const dialog = await pickTime(planTitle, freeDay);
      await dialog.getByRole("button", { name: "Request this time" }).click();
    },
    requestSent: (planTitle: string) =>
      dialogFor(planTitle).getByText("Request sent", { exact: true }),
  };
}
