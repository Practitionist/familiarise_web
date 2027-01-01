import type { Page } from "@playwright/test";

/** `/onboarding/gate`, the one step before a new member's dashboard. */
export function onboardingGateScreen(page: Page) {
  return {
    heading: page.getByRole("heading", { name: "One last step" }),
    async finish(dateOfBirth: string) {
      await page.getByLabel("Date of birth").fill(dateOfBirth);
      await page
        .getByRole("checkbox", { name: /I agree to the Terms and Conditions/ })
        .check();
      await page
        .getByRole("checkbox", { name: /I've read the Privacy Policy/ })
        .check();
      await page.getByRole("button", { name: "Continue", exact: true }).click();
    },
  };
}
