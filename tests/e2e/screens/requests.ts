import type { Page } from "@playwright/test";

/** `/dashboard/expert/<id>/requests`, the expert's inbox of requests to answer. */
export function requestsScreen(page: Page) {
  const row = (planTitle: string) =>
    page.getByRole("main").getByRole("listitem").filter({ hasText: planTitle });
  const booked = page.getByRole("dialog", { name: "Booked" });
  return {
    /** From any page of the expert's dashboard; the link also carries the count. */
    async open() {
      await page
        .getByRole("link", { name: /^Booking requests/ })
        .first()
        .click();
    },
    row,
    /** Confirms the times the learner asked for. */
    async approve(planTitle: string) {
      await row(planTitle)
        .getByRole("button", { name: "Approve", exact: true })
        .click();
      await page
        .getByRole("dialog", { name: "Confirm requested times" })
        .getByRole("button", { name: "Set these times" })
        .click();
    },
    booked,
    /** A paid request: the times are held until the learner pays. */
    timesHeld: page.getByRole("dialog", { name: "Times held" }),
    async showMentorships() {
      await page.getByRole("tab", { name: /^Mentorships/ }).click();
    },
    /** Opens the page where the expert places the plan's sessions, and lets it pick them. */
    async placeThisWeek(planTitle: string) {
      await row(planTitle)
        .getByRole("link", { name: "Set times", exact: true })
        .click();
      await page
        .getByRole("button", { name: "Auto-schedule this week" })
        .click();
    },
    async closeBooked() {
      await booked.getByRole("button", { name: "Back to requests" }).click();
    },
    async decline(planTitle: string, learnerName: string) {
      await row(planTitle)
        .getByRole("button", { name: `More actions for ${learnerName}` })
        .click();
      await page.getByRole("menuitem", { name: "Decline" }).click();
      await page
        .getByRole("alertdialog", { name: "Decline this request?" })
        .getByRole("button", { name: "Decline", exact: true })
        .click();
    },
    nothingToAnswer: page.getByText("No consultation requests"),
  };
}
