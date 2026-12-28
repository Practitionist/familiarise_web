import type { Page } from "@playwright/test";

/** `/auth/signup`. */
export function signUpScreen(page: Page) {
  return {
    async open() {
      await page.goto("/auth/signup");
    },
    async signUp(
      { name, email }: { name: string; email: string },
      secret: string,
    ) {
      await page.getByLabel("Your name", { exact: true }).fill(name);
      await page.getByLabel("Email", { exact: true }).fill(email);
      await page.getByLabel("Password", { exact: true }).fill(secret);
      await page.getByRole("button", { name: "Create account" }).click();
    },
  };
}
