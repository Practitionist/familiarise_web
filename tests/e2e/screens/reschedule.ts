import type { Page } from "@playwright/test";

/** `/dashboard/learner/<id>/appointments/<id>/reschedule`: the booked week and its footer. */
export function rescheduleScreen(page: Page) {
  return {
    intro: (expert: string) =>
      page.getByText(`Choose a new time for your consultation with ${expert}`),
    /** The open half-hour from 9:00 pm on the Saturday on screen; the range a click picks follows a full stop. */
    async pickSaturdayNinePm() {
      await page
        .getByRole("grid")
        .getByRole("button", { name: /^Open · Sat\b[^.]*\b9:00\s?pm(\.|$)/i })
        .click();
    },
    // The visible line; a hidden live region repeats it for screen readers.
    oneTimePicked: page
      .getByRole("paragraph")
      .filter({ hasText: /^1 of 1 time picked$/ }),
    async requestPickedTime() {
      await page.getByRole("button", { name: "Request this time" }).click();
    },
    // The toast is also announced to screen readers, so the words can match twice.
    confirmedNotice: page
      .getByText("New time confirmed", { exact: true })
      .first(),
  };
}
