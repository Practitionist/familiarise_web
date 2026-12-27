import type { Page } from "@playwright/test";

import { openSettingsSection } from "./settings";

/** Settings › Notifications of the learner's dashboard. */
export function notificationSettingsScreen(page: Page) {
  return {
    /** From any page of the signed-in person's dashboard. */
    async open() {
      await openSettingsSection(page, /^Notifications/);
    },
    choice: (name: string) => page.getByRole("switch", { name, exact: true }),
    /** A line of the "Always sent, whatever you choose here" list. */
    alwaysSent: (text: string) =>
      page
        .getByTestId("notification-always-sent")
        .getByRole("listitem")
        .filter({ hasText: text }),
  };
}
