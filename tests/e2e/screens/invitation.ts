import type { Page } from "@playwright/test";

/** `/organizations/invite/<token>`, the page behind an invitation's link. */
export function invitationScreen(page: Page) {
  return {
    async open(token: string) {
      await page.goto(`/organizations/invite/${token}`);
    },
    /** The page before sign-in. */
    invitedHeading: (organisation: string) =>
      page.getByRole("heading", {
        name: `${organisation} invited you to join`,
      }),
    invitedAs: page.getByText("You’d join as a"),
    /** The page's own link; the site header's "Sign in" would forget the invitation. */
    async signInToAccept() {
      await page.getByRole("link", { name: "Sign in to join" }).click();
    },
    /** The page asks a signed-in person before it joins them. */
    askToJoin: (organisation: string) =>
      page.getByRole("heading", { name: `Join ${organisation}?` }),
    async join(organisation: string) {
      await page.getByRole("button", { name: `Join ${organisation}` }).click();
    },
    async openOrganisation(organisation: string) {
      await page.getByRole("link", { name: `Open ${organisation}` }).click();
    },
  };
}
