import { availabilityScreen } from "../screens/availability";
import { expertProfileScreen } from "../screens/expert-profile";
import { signInScreen } from "../screens/sign-in";
import { openDatabase } from "../support/database";
import { HOURS_EXPERT, HOURS_PLAN, LEARNER, PASSWORD } from "../support/people";
import { expect, test } from "../support/test";

const db = openDatabase();
const weeklyHours = () =>
  db.availabilityWindowWeekly.findMany({
    where: { expertProfile: { user: { email: HOURS_EXPERT.email } } },
    select: {
      localStartDay: true,
      localStartMinutes: true,
      localEndMinutes: true,
    },
  });
// One-hour starts inside 10:00 to 12:00, and inside 15:00 to 17:00.
const MORNING = [/^10:00\s*am$/i, /^10:30\s*am$/i, /^11:00\s*am$/i];
const AFTERNOON = [/^3:00\s*pm$/i, /^3:30\s*pm$/i, /^4:00\s*pm$/i];

test.afterAll(() => db.$disconnect());

test("an expert changes their weekly hours, and a learner is offered only the new ones", async ({
  page,
  anotherPerson,
}) => {
  const expert = await db.expertProfile.findFirstOrThrow({
    where: { user: { email: HOURS_EXPERT.email } },
    select: { id: true },
  });

  const signIn = signInScreen(page);
  await signIn.open();
  await signIn.signIn(LEARNER.email, PASSWORD);
  await expect(page).toHaveURL(/\/dashboard\/learner\//);

  const profile = expertProfileScreen(page);
  await page.goto(`/explore/experts/${expert.id}`);
  await profile.openNextMonth(HOURS_PLAN.title);
  await profile.pickDay("Monday");
  await expect(profile.freeTimes).toHaveText(MORNING);
  await expect(profile.day("Wednesday")).toHaveAccessibleName(/has free times/);

  const theirPage = await anotherPerson();
  const theirSignIn = signInScreen(theirPage);
  await theirSignIn.open();
  await theirSignIn.signIn(HOURS_EXPERT.email, PASSWORD);
  await expect(theirPage).toHaveURL(/\/dashboard\/expert\//);

  const availability = availabilityScreen(theirPage);
  await availability.open();
  await availability.moveHoursLater("Monday", "15:00", "17:00");
  await availability.removeHours("Wednesday");
  await availability.save();
  await expect(availability.savedNotice).toBeVisible();
  await expect.poll(weeklyHours).toEqual([
    {
      localStartDay: "MONDAY",
      localStartMinutes: 15 * 60,
      localEndMinutes: 17 * 60,
    },
  ]);

  // The learner comes back to the same profile.
  await page.goto(`/explore/experts/${expert.id}`);
  await profile.openNextMonth(HOURS_PLAN.title);
  await profile.pickDay("Monday");
  await expect(profile.freeTimes).toHaveText(AFTERNOON);
  await profile.pickDay("Wednesday");
  await expect(profile.noFreeTimes).toBeVisible();
  await expect(profile.freeTimes).toHaveCount(0);

  // The expert adds Friday night, 10 pm to 2 am, and reads it back after a reload.
  await availability.openDay("Friday", "22:00", "02:00");
  await availability.save();
  await expect
    .poll(async () =>
      (await weeklyHours()).find((row) => row.localStartDay === "FRIDAY"),
    )
    .toEqual({
      localStartDay: "FRIDAY",
      localStartMinutes: 22 * 60,
      localEndMinutes: 2 * 60,
    });
  await theirPage.reload();
  await expect(availability.slot("Friday").start).toHaveValue("22:00");
  await expect(availability.slot("Friday").end).toHaveValue("02:00");
  await expect(availability.overnightNote("2:00 am on Saturday")).toBeVisible();
});
