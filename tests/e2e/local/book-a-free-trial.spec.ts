import { expertProfileScreen } from "../screens/expert-profile";
import { signInScreen } from "../screens/sign-in";
import { openDatabase } from "../support/database";
import {
  PASSWORD,
  TRIAL_EXPERT,
  TRIAL_LEARNER,
  TRIAL_PLAN,
} from "../support/people";
import { expect, test } from "../support/test";

const db = openDatabase();
const trials = () =>
  db.trial.findMany({
    where: { mentorshipPlan: { title: TRIAL_PLAN.title } },
    select: {
      status: true,
      agreedPricePaise: true,
      learnerProfile: { select: { user: { select: { email: true } } } },
      appointment: {
        select: {
          appointmentType: true,
          payments: { select: { id: true } },
          occurrences: {
            select: { isTentative: true, completionStatus: true },
          },
        },
      },
    },
  });

test.afterAll(() => db.$disconnect());

test("a learner books a free trial, and the profile offers no second one", async ({
  page,
}) => {
  const expert = await db.expertProfile.findFirstOrThrow({
    where: { user: { email: TRIAL_EXPERT.email } },
    select: { id: true },
  });
  const profilePage = `/explore/experts/${expert.id}`;

  const signIn = signInScreen(page);
  await signIn.open();
  await signIn.signIn(TRIAL_LEARNER.email, PASSWORD);
  await expect(page).toHaveURL(/\/dashboard\/consultee\//);

  await page.goto(profilePage);
  const profile = expertProfileScreen(page);
  await profile.bookFreeTrial(TRIAL_EXPERT.name);
  await expect(profile.trialBooked(TRIAL_EXPERT.name)).toBeVisible();

  // Free, so the time is confirmed at once and nothing is charged.
  await expect.poll(async () => (await trials()).length).toBe(1);
  const [trial] = await trials();
  expect(trial.status).toBe("SCHEDULED");
  expect(trial.agreedPricePaise).toBe(BigInt(0));
  expect(trial.learnerProfile.user.email).toBe(TRIAL_LEARNER.email);
  expect(trial.appointment?.appointmentType).toBe("TRIAL");
  expect(trial.appointment?.occurrences).toEqual([
    { isTentative: false, completionStatus: "SCHEDULED" },
  ]);
  expect(trial.appointment?.payments).toEqual([]);

  // A later visit, while that trial is open.
  await page.goto(profilePage);
  await expect(profile.trialTaken).toBeDisabled();
  await expect(profile.trialOffers).toHaveCount(0);
  await profile.startMentorship();
  await expect(profile.startDateNext).toBeVisible();
  await expect(profile.trialOffers).toHaveCount(0);
  expect(await trials()).toHaveLength(1);
});
