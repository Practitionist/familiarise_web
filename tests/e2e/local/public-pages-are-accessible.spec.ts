import { expectAccessible } from "../support/accessibility";
import { expect, test } from "../support/test";

test.use({ contextOptions: { reducedMotion: "reduce" } });

for (const path of [
  "/auth/forgot-password",
  "/auth/reset-password",
  "/auth/reset-password?token=one-time-token",
]) {
  test(`${path} has no accessibility fault`, async ({ page }) => {
    await page.goto(path);
    await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
    await expectAccessible(page);
  });
}

for (const path of ["/explore/experts", "/explore/programs"]) {
  test(`${path} has no accessibility fault`, async ({ page }) => {
    await page.goto(path);
    // The results replace a skeleton, which has nothing to read.
    await expect(page.getByRole("article").first()).toBeVisible();
    await expectAccessible(page);
  });
}
