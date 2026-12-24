import type { Page } from "@playwright/test";

/** The Appointments page of the learner's and of the expert's dashboard. */
export function appointmentsScreen(page: Page) {
  const panel = page.getByRole("tabpanel");
  const booking = (title: string) =>
    panel.getByRole("button", { name: title, exact: true });
  const openMenu = async (title: string) => {
    await page
      .getByRole("button", { name: `More actions for ${title}` })
      .click();
  };
  const cancelDialog = page.getByRole("alertdialog");
  const askToCancel = async (title: string) => {
    await openMenu(title);
    await page.getByRole("menuitem", { name: "Cancel booking" }).click();
  };
  const confirmCancel = async () => {
    await cancelDialog.getByRole("button", { name: "Cancel booking" }).click();
  };
  const leaveDialog = page.getByRole("alertdialog", { name: /^Leave / });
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
    booking,
    listed: (text: string) => panel.getByText(text).first(),
    /** Opens the booking's summary, then its own page. */
    async openDetails(title: string) {
      await booking(title).click();
      await page
        .getByRole("dialog", { name: title })
        .getByRole("link", { name: "View full details" })
        .click();
    },
    async reschedule(title: string) {
      await openMenu(title);
      await page
        .getByRole("menuitem", { name: "Reschedule", exact: true })
        .click();
    },
    /** Opens the dialog that says what cancelling returns. */
    askToCancel,
    cancelDialog,
    confirmCancel,
    async cancelBooking(title: string) {
      await askToCancel(title);
      await confirmCancel();
    },
    /** A webinar or class seat: opens the dialog that says what leaving refunds. */
    async askToLeave(title: string) {
      await openMenu(title);
      await page.getByRole("menuitem", { name: "Leave event" }).click();
    },
    leaveDialog,
    async confirmLeave() {
      await leaveDialog.getByRole("button", { name: "Yes, Leave" }).click();
    },
    leftNotice: page.getByText("Left event", { exact: true }).first(),
    // The toast is also announced to screen readers, so the words can match twice.
    cancelledNotice: page
      .getByText("Appointment cancelled", { exact: true })
      .first(),
  };
}
