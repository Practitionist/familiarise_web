import { expectAccessible } from "../support/accessibility";
import { expect, test } from "../support/test";

for (const path of [
  "/auth/forgot-password",
  "/auth/reset-password",
  "/auth/reset-password?token=one-time-token",
  "/explore/experts",
  "/explore/programs",
]) {
  test(`${path} has no accessibility fault`, async ({ page }) => {
    await page.goto(path);
    await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
    await expectAccessible(page);
  });
}
