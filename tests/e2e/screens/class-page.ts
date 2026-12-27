import type { Page } from "@playwright/test";

/** `/explore/programs/plans/classes/<planId>`, a class's public page. */
export function classPageScreen(page: Page) {
  return {
    async open(planId: string) {
      await page.goto(`/explore/programs/plans/classes/${planId}`);
    },
    heading: (title: string) =>
      page.getByRole("heading", { level: 1, name: title, exact: true }),
    /** The registration card's link; a signed-in person gets it once the page has loaded. */
    async register() {
      await page.getByRole("link", { name: /Register Now$/ }).click();
    },
  };
}
