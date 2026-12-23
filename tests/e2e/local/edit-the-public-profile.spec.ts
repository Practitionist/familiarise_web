import { expertProfileScreen } from "../screens/expert-profile";
import { profileSettingsScreen } from "../screens/profile-settings";
import { signInScreen } from "../screens/sign-in";
import { openDatabase } from "../support/database";
import { PASSWORD, PROFILE_EXPERT } from "../support/people";
import { expect, test } from "../support/test";

const db = openDatabase();
const publicWords = () =>
  db.expertProfile.findFirstOrThrow({
    where: { user: { email: PROFILE_EXPERT.email } },
    select: { headline: true, description: true, verificationStatus: true },
  });
// As the fixture writes them; neither is re-reviewed after an edit.
const BEFORE = {
  headline: "Career coach",
  summary: "Helps you decide your next career step.",
};
const AFTER = {
  headline: "Coach for first-time managers",
  summary: "Helps new managers run their first year with a team.",
};

test.afterAll(() => db.$disconnect());

test("an expert rewrites their headline and summary, and a visitor who saw the old ones reads the new", async ({
  page,
  anotherPerson,
}) => {
  const expert = await db.expertProfile.findFirstOrThrow({
    where: { user: { email: PROFILE_EXPERT.email } },
    select: { id: true },
  });
  const address = `/explore/experts/${expert.id}`;

  // The signed-out visitor reads the page first, which leaves a copy in the cache.
  const profile = expertProfileScreen(page);
  await page.goto(address);
  await expect(profile.says(BEFORE.headline)).toBeVisible();
  await expect(profile.says(BEFORE.summary)).toBeVisible();
  // Without a cached copy the last step would pass with no purge at all.
  const again = await page.reload();
  expect(again?.headers()["x-nextjs-cache"]).toBe("HIT");

  const theirPage = await anotherPerson();
  const signIn = signInScreen(theirPage);
  await signIn.open();
  await signIn.signIn(PROFILE_EXPERT.email, PASSWORD);
  await expect(theirPage).toHaveURL(/\/dashboard\/consultant\//);

  const settings = profileSettingsScreen(theirPage);
  await settings.open();
  await settings.rewrite(BEFORE, AFTER);
  await settings.save();
  await expect(settings.savedNotice).toBeVisible();
  await expect.poll(publicWords).toEqual({
    headline: AFTER.headline,
    description: AFTER.summary,
    verificationStatus: "VERIFIED",
  });

  // The visitor comes back well inside the page's five-minute window.
  await page.goto(address);
  await expect(profile.says(AFTER.headline)).toBeVisible();
  await expect(profile.says(AFTER.summary)).toBeVisible();
  await expect(profile.says(BEFORE.headline)).toBeHidden();
  await expect(profile.says(BEFORE.summary)).toBeHidden();
});
