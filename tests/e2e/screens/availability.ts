import { expect, type Page } from "@playwright/test";

/** The Availability page of the expert's dashboard: the weekly days and their save bar. */
export function availabilityScreen(page: Page) {
  const form = page.getByRole("form", { name: "Availability form" });
  return {
    /** From any page of the signed-in expert's dashboard. */
    async open() {
      await page
        .getByRole("link", { name: "Availability", exact: true })
        .first()
        .click();
    },
    /** Retypes the day's first slot. A later `to` goes in first, so no half-typed pair is invalid. */
    async moveHoursLater(day: string, from: string, to: string) {
      for (const [edge, value] of [
        ["end", to],
        ["start", from],
      ]) {
        const input = form.getByLabel(`${day} ${edge}, slot 1`, {
          exact: true,
        });
        await input.fill(value);
        await expect(input).toHaveValue(value);
      }
    },
    async removeHours(day: string) {
      await form
        .getByRole("button", { name: `Delete slot 1 for ${day}` })
        .click();
    },
    async save() {
      await form.getByRole("button", { name: "Save changes" }).click();
    },
    // The toast is also announced to screen readers, so the words can match twice.
    savedNotice: page
      .getByText("Your profile settings have been successfully updated.")
      .first(),
  };
}
