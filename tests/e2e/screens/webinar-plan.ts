import type { Page } from "@playwright/test";

/** `/explore/programs/plans/webinars/<planId>`, the public webinar page. */
export function webinarPlanScreen(page: Page) {
  return {
    async open(planId: string) {
      await page.goto(`/explore/programs/plans/webinars/${planId}`);
    },
    heading: (title: string) =>
      page.getByRole("heading", { level: 1, name: title, exact: true }),
    /** The registration card's link, shown once the signed-in person is known. */
    async register() {
      await page.getByRole("link", { name: /& Register Now$/ }).click();
    },
  };
}
