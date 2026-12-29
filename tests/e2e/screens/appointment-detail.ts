import type { Page } from "@playwright/test";

/** `/dashboard/learner/<id>/appointments/<appointmentId>`: one booking. */
export function appointmentDetailScreen(page: Page) {
  return {
    async open(home: string, appointmentId: string) {
      await page.goto(`${home}/appointments/${appointmentId}`);
    },
    /** Opens the dialog that says what cancelling returns. */
    async askToCancel() {
      await page
        .getByRole("group", { name: "Manage booking" })
        .getByRole("button", { name: "Cancel booking" })
        .click();
    },
    heading: (title: string) =>
      page.getByRole("heading", { level: 1, name: title, exact: true }),
    /** A class's session rows, earliest first. */
    sessions: page.getByRole("listitem").filter({ hasText: /Session \d/ }),
  };
}
