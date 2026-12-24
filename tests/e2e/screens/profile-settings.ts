import { expect, type Page } from "@playwright/test";

import { openSettingsSection, profileSavedNotice } from "./settings";

/** Settings, Profile in the expert's dashboard: the words of their public page. */
export function profileSettingsScreen(page: Page) {
  const form = page.getByRole("form", { name: "Profile form" });
  const headline = form.getByLabel("Professional Headline", { exact: true });
  const summary = form.getByLabel("Professional Summary", { exact: true });
  return {
    /** From any page of the signed-in expert's dashboard. */
    async open() {
      await openSettingsSection(page, /^Profile\b/);
    },
    async save() {
      await form.getByRole("button", { name: "Save changes" }).click();
    },
    savedNotice: profileSavedNotice(page),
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
