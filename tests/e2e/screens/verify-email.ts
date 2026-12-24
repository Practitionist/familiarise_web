import type { Page } from "@playwright/test";

/** `/auth/verify-email`, where the emailed code is typed. */
export function verifyEmailScreen(page: Page) {
  return {
    heading: page.getByRole("heading", { name: "Verify your email" }),
    /** The address named in the sentence that says where the code went. */
    sentTo: (email: string) => page.getByText(email, { exact: true }),
    codeField: page.getByLabel("Verification code"),
    verifyButton: page.getByRole("button", { name: "Verify email" }),
  };
}
