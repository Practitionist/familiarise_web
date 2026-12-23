import type { Page } from "@playwright/test";

/** Settings › Notifications of the learner's dashboard. */
export function notificationSettingsScreen(page: Page) {
  return {
    /** From any page of the signed-in person's dashboard. */
    async open() {
      await page
        .getByRole("link", { name: "Settings", exact: true })
        .first()
        .click();
      await page
        .getByRole("navigation", { name: "Settings sections" })
        .getByRole("link", { name: /^Notifications/ })
        .click();
    },
    choice: (name: string) => page.getByRole("switch", { name, exact: true }),
    /** A line of the "Always sent, whatever you choose here" list. */
    alwaysSent: (text: string) =>
      page.getByRole("listitem").filter({ hasText: text }),
  };
}
