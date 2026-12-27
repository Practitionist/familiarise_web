import { expect, type Page } from "@playwright/test";

import { profileSavedNotice } from "./settings";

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
        .getByRole("button", { name: `Remove slot 1 for ${day}` })
        .click();
    },
    /** Opens a closed day and types its hours; an end before the start runs overnight. */
    async openDay(day: string, from: string, to: string) {
      await form.getByRole("switch", { name: `Open on ${day}` }).click();
      await this.moveHoursLater(day, from, to);
    },
    /** The day's first slot as the inputs hold it. */
    slot: (day: string) => ({
      start: form.getByLabel(`${day} start, slot 1`, { exact: true }),
      end: form.getByLabel(`${day} end, slot 1`, { exact: true }),
    }),
    overnightNote: (until: string) =>
      form.getByText(`Runs overnight, until ${until}`, { exact: true }),
    async save() {
      await form.getByRole("button", { name: "Save changes" }).click();
    },
    savedNotice: profileSavedNotice(page),
  };
}
