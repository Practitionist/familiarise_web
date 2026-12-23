import type { Page } from "@playwright/test";

/** `/form/onboarding`, the learner's two steps. */
export function onboardingScreen(page: Page) {
  const finish = page.getByRole("button", { name: "Complete Registration" });
  return {
    /** Filled from the session, so it also says that the step is ready for typing. */
    email: page.getByLabel("Email", { exact: true }),
    async tellAboutYourself(name: string, dateOfBirth: string) {
      await page.getByLabel("Full Name").fill(name);
      await page.getByLabel("Date of birth").fill(dateOfBirth);
      await page.getByText("I want expert guidance", { exact: true }).click();
      await page.getByRole("button", { name: "Continue", exact: true }).click();
    },
    finishButton: finish,
    async acceptAndFinish() {
      await page
        .getByRole("checkbox", { name: /I agree to the Terms and Conditions/ })
        .check();
      await page
        .getByRole("checkbox", { name: /I've read the Privacy Policy/ })
        .check();
      await finish.click();
    },
  };
}
