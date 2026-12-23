import type { Page } from "@playwright/test";

/** `/auth/signin`. */
export function signInScreen(page: Page) {
  const password = page.getByLabel("Password", { exact: true });
  return {
    async open() {
      await page.goto("/auth/signin");
    },
    heading: page.getByRole("heading", { name: "Sign in to your account" }),
    async signIn(email: string, secret: string) {
      await page.getByLabel("Email", { exact: true }).fill(email);
      await password.fill(secret);
      await page.getByRole("button", { name: "Sign In with Email" }).click();
    },
    /** The sentence under the field the server refused. */
    fieldError: page.getByRole("alert").filter({ hasText: "password" }),
  };
}
