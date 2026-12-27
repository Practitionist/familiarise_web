import type { Page } from "@playwright/test";

/** The home page of the learner's dashboard. */
export function learnerHomeScreen(page: Page) {
  return {
    greeting: (firstName: string) =>
      page.getByRole("heading", { name: `Welcome back, ${firstName}` }),
  };
}
