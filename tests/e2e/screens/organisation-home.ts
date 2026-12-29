import type { Page } from "@playwright/test";

/** `/dashboard/organization/<id>/home`, as a sponsored learner sees it. */
export function organisationHomeScreen(page: Page) {
  const main = page.getByRole("main");
  return {
    async open(organisationId: string) {
      await page.goto(`/dashboard/organization/${organisationId}/home`);
    },
    /** What the member must pay themself, with the link that goes there. */
    async payWhatIOwe(amount: string) {
      await main
        .getByRole("link", {
          name: `Pay: You owe ${amount} for one extra session`,
        })
        .click();
    },
    allowance: main.getByRole("heading", {
      name: "What you have left this month",
    }),
    myProgram: main.getByRole("link", { name: "My program" }),
    /** The shell names the organisation in more than one place. */
    organisationName: (name: string) =>
      page.getByText(name, { exact: true }).filter({ visible: true }).first(),
  };
}
