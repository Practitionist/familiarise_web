import type { Page } from "@playwright/test";

/** `/dashboard/{admin,staff}/…`, the operators' console. */
export function backOfficeScreen(page: Page) {
  return {
    /** By address, as a person who was sent or guessed the link. */
    async visit(path: string) {
      await page.goto(path);
    },
    /** A learner's own navigation, where a refused one is sent back to. */
    ownAppointmentsLink: page
      .getByRole("link", { name: "Appointments", exact: true })
      .first(),
    /** The console's own navigation, the sign that its shell is on the page. */
    supportInboxLink: page
      // The menu entry, with its count when cases wait.
      .getByRole("link", { name: /^Support(\s*\d+\+?(\s*new)?)?$/ })
      .first(),
    usersHeading: page.getByRole("heading", {
      name: "People",
      exact: true,
      level: 1,
    }),
    /** An organisation's sign-in service, on that organisation's page. */
    ssoProvider: (domain: string) =>
      page.getByRole("row").filter({ hasText: domain }),
    async approveSsoProvider(domain: string, reason: string) {
      await page
        .getByRole("row")
        .filter({ hasText: domain })
        .getByRole("button", { name: "Approve" })
        .click();
      const dialog = page.getByRole("dialog", { name: /^Approve / });
      await dialog.getByLabel("Reason").fill(reason);
      await dialog.getByRole("button", { name: "Approve" }).click();
    },
    /** The directory's table row for one account. */
    userRow: (email: string) =>
      page.getByRole("row").filter({ hasText: email }),
  };
}
