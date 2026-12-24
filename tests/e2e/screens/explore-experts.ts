import type { Page } from "@playwright/test";

/** `/explore/experts`, the public directory. */
export function exploreExpertsScreen(page: Page) {
  return {
    async open() {
      await page.goto("/explore/experts");
    },
    async openExpert(name: string) {
      await page.getByRole("searchbox", { name: "Search experts" }).fill(name);
      await page
        .getByRole("article", { name })
        .getByRole("link", { name: "View Profile" })
        .click();
    },
  };
}
