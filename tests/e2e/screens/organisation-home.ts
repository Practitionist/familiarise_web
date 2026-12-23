import type { Page } from "@playwright/test";

/** `/dashboard/organization/<id>/home`, as a sponsored learner sees it. */
export function organisationHomeScreen(page: Page) {
  const main = page.getByRole("main");
  return {
    sponsoredSessions: main.getByRole("heading", {
      name: "Your sponsored sessions live here",
    }),
    myProgram: main.getByRole("link", { name: "Open My Program" }),
    /** The shell names the organisation in more than one place. */
    organisationName: (name: string) =>
      page.getByText(name, { exact: true }).filter({ visible: true }).first(),
  };
}
