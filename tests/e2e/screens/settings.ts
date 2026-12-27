import type { Page } from "@playwright/test";

/** A section of the dashboard's Settings, from any page of the signed-in person's dashboard. */
export async function openSettingsSection(page: Page, section: RegExp) {
  await page
    .getByRole("link", { name: "Settings", exact: true })
    .first()
    .click();
  await page
    .getByRole("navigation", { name: "Settings sections" })
    .getByRole("link", { name: section })
    .click();
}

/** The toast after the expert saves their profile or hours. */
export const profileSavedNotice = (page: Page) =>
  // The toast is also announced to screen readers, so the words can match twice.
  page
    .getByText("Your profile settings have been successfully updated.")
    .first();
