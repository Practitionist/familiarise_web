import type { Page } from "@playwright/test";

/** `/dashboard/staff/support`: the Support inbox and the case opened beside it. */
export function supportInboxScreen(page: Page) {
  return {
    heading: page.getByRole("heading", { name: "Support inbox" }),
    async openCase(subject: string) {
      await page
        .getByRole("listitem")
        .filter({ hasText: subject })
        .getByRole("link")
        .click();
    },
    conversation: page.getByRole("log", { name: "Conversation" }),
    async reply(message: string) {
      await page
        .getByRole("textbox", { name: "Reply to the customer" })
        .fill(message);
      await page.getByRole("button", { name: "Send reply" }).click();
    },
  };
}
