import type { Page } from "@playwright/test";

/** The Appointments page of the learner's and of the expert's dashboard. */
export function appointmentsScreen(page: Page) {
  const panel = page.getByRole("tabpanel");
  return {
    /** From any page of the signed-in person's dashboard. */
    async open() {
      await page
        .getByRole("link", { name: "Appointments", exact: true })
        .first()
        .click();
    },
    async showTab(name: "Upcoming" | "Cancelled") {
      await page.getByRole("tab", { name: new RegExp(`^${name}`) }).click();
    },
    booking: (title: string) =>
      panel.getByRole("button", { name: title, exact: true }),
    listed: (text: string) => panel.getByText(text).first(),
    /** Opens the booking's summary, then its own page. */
    async openDetails(title: string) {
      await panel.getByRole("button", { name: title, exact: true }).click();
      await page
        .getByRole("dialog", { name: title })
        .getByRole("link", { name: "View full details" })
        .click();
    },
    async reschedule(title: string) {
      await page
        .getByRole("button", { name: `More actions for ${title}` })
        .click();
      await page
        .getByRole("menuitem", { name: "Reschedule", exact: true })
        .click();
    },
    async cancelBooking(title: string) {
      await page
        .getByRole("button", { name: `More actions for ${title}` })
        .click();
      await page.getByRole("menuitem", { name: "Cancel booking" }).click();
      await page
        .getByRole("alertdialog")
        .getByRole("button", { name: "Cancel booking" })
        .click();
    },
    // The toast is also announced to screen readers, so the words can match twice.
    cancelledNotice: page
      .getByText("Appointment cancelled", { exact: true })
      .first(),
  };
}
