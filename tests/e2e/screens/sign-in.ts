import { expect, type Page } from "@playwright/test";

import { PASSWORD } from "../support/people";

/** `/auth/signin`, and `/auth/two-factor` which follows it for staff. */
export function signInScreen(page: Page) {
  const password = page.getByLabel("Password", { exact: true });
  return {
    async open() {
      await page.goto("/auth/signin");
    },
    heading: page.getByRole("heading", { name: "Sign in", exact: true }),
    async signIn(email: string, secret: string) {
      await page.getByLabel("Email", { exact: true }).fill(email);
      await password.fill(secret);
      await page.getByRole("button", { name: "Sign in", exact: true }).click();
    },
    /** With the organisation's own sign-in, offered once a covered address is typed. */
    async signInWithWork(email: string, organisation: string) {
      const field = page.getByLabel("Email", { exact: true });
      await field.fill(email);
      await field.blur();
      await page
        .getByRole("button", { name: `Sign in with ${organisation}` })
        .click();
    },
    /** The second step of a staff sign-in: the authenticator's code. */
    async enterCode(code: string) {
      await page.getByLabel("Authenticator code").fill(code);
      await page.getByRole("button", { name: "Verify", exact: true }).click();
    },
    /** The sentence under the field the server refused. */
    fieldError: page.getByRole("alert").filter({ hasText: "password" }),
  };
}

/** Signs this person in and answers the address of their own dashboard, without its last page. */
export async function signInAs(
  page: Page,
  who: { email: string },
  side: "learner" | "expert" = "learner",
): Promise<string> {
  const screen = signInScreen(page);
  await screen.open();
  await screen.signIn(who.email, PASSWORD);
  await expect(page).toHaveURL(new RegExp(`/dashboard/${side}/`));
  return page.url().replace(/(\/dashboard\/\w+\/[^/?]+).*/, "$1");
}
