import type { Page } from "@playwright/test";

/** A learner's `Help & support` page, and the page of one of their cases. */
export function supportCasesScreen(page: Page) {
  const dialog = page.getByRole("dialog", { name: "New support case" });
  return {
    /** From any page of the signed-in learner's dashboard. */
    async open() {
      await page
        .getByRole("link", { name: "Help & support", exact: true })
        .first()
        .click();
    },
    async raise(request: { about: string; subject: string; details: string }) {
      await page.getByRole("button", { name: "New support case" }).click();
      await dialog
        .getByRole("combobox", { name: /^What's this about/ })
        .click();
      await page
        .getByRole("option", { name: request.about, exact: true })
        .click();
      await dialog
        .getByRole("textbox", { name: /^Subject/ })
        .fill(request.subject);
      await dialog
        .getByRole("textbox", { name: /^Details/ })
        .fill(request.details);
      await dialog.getByRole("button", { name: "Create support case" }).click();
    },
    async openCase(subject: string) {
      await page.getByRole("link").filter({ hasText: subject }).click();
    },
    heading: (subject: string) =>
      page.getByRole("heading", { name: subject, exact: true }),
    conversation: page.getByRole("log", { name: "Conversation" }),
  };
}
