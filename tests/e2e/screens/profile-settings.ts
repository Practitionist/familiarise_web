import { expect, type Page } from "@playwright/test";

/** Settings, Profile in the expert's dashboard: the words of their public page. */
export function profileSettingsScreen(page: Page) {
  const form = page.getByRole("form", { name: "Profile form" });
  const headline = form.getByLabel("Professional Headline", { exact: true });
  const summary = form.getByLabel("Professional Summary", { exact: true });
  return {
    /** From any page of the signed-in expert's dashboard. */
    async open() {
      await page
        .getByRole("link", { name: "Settings", exact: true })
        .first()
        .click();
      await page
        .getByRole("navigation", { name: "Settings sections" })
        .getByRole("link", { name: /^Profile\b/ })
        .click();
    },
    async save() {
      await form.getByRole("button", { name: "Save changes" }).click();
    },
    // The toast is also announced to screen readers, so the words can match twice.
    savedNotice: page
      .getByText("Your profile settings have been successfully updated.")
      .first(),
    /** Retypes both, once the saved words have filled the fields. */
    async rewrite(
      shown: { headline: string; summary: string },
      next: { headline: string; summary: string },
    ) {
      await expect(headline).toHaveValue(shown.headline);
      await expect(summary).toHaveValue(shown.summary);
      await headline.fill(next.headline);
      await summary.fill(next.summary);
    },
  };
}
