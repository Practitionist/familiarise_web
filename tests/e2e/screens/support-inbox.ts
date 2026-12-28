import type { Page } from "@playwright/test";

/** `/dashboard/staff/support`: the list of cases and the conversation beside it. */
export function supportInboxScreen(page: Page) {
  return {
    async open() {
      await page.goto("/dashboard/staff/support");
    },
    heading: page.getByRole("heading", { name: "Support", level: 1 }),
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
