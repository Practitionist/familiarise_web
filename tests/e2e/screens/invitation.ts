import type { Page } from "@playwright/test";

/** `/organizations/invite/<token>`, the page behind an invitation's link. */
export function invitationScreen(page: Page) {
  return {
    async open(token: string) {
      await page.goto(`/organizations/invite/${token}`);
    },
    heading: (organisation: string) =>
      page.getByRole("heading", { name: `Join ${organisation}` }),
    invitedAs: page.getByText("You've been invited as a"),
    /** The card's button; the site header's "Sign in" is a link and would forget the invitation. */
    async signInToAccept() {
      await page.getByRole("button", { name: "Sign in", exact: true }).click();
    },
  };
}
