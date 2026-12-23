import { appointmentsScreen } from "../screens/appointments";
import { checkoutScreen } from "../screens/checkout";
import { expertProfileScreen } from "../screens/expert-profile";
import { signInScreen } from "../screens/sign-in";
import { openDatabase } from "../support/database";
import { EXPERT, FREE_PLAN, LEARNER, PASSWORD } from "../support/people";
import { expect, test } from "../support/test";

const db = openDatabase();
const booking = () =>
  db.consultation.findFirst({
    where: { consultationPlan: { title: FREE_PLAN.title } },
    select: {
      status: true,
      cancelledByUser: { select: { email: true } },
      appointment: {
        select: {
          payments: {
            select: {
              amountPaise: true,
              _count: { select: { refunds: true } },
            },
          },
        },
      },
    },
  });

test.afterAll(() => db.$disconnect());

test("a learner cancels a free booking, and both dashboards agree", async ({
  page,
  anotherPerson,
}) => {
  const expert = await db.expertProfile.findFirstOrThrow({
    where: { user: { email: EXPERT.email } },
    select: { id: true },
  });

  const signIn = signInScreen(page);
  await signIn.open();
  await signIn.signIn(LEARNER.email, PASSWORD);
  await expect(page).toHaveURL(/\/dashboard\/consultee\//);

  await page.goto(`/explore/experts/${expert.id}`);
  await expertProfileScreen(page).bookFirstFreeTime(FREE_PLAN.title);
  await checkoutScreen(page).confirmFreeBooking();
  await expect(page).toHaveURL(/\/dashboard\/consultee\//);
  await expect.poll(async () => (await booking())?.status).toBe("APPROVED");

  const mine = appointmentsScreen(page);
  await mine.open();
  await mine.cancelBooking(FREE_PLAN.title);
  await expect(mine.cancelledNotice).toBeVisible();

  await expect.poll(async () => (await booking())?.status).toBe("CANCELLED");
  const row = await booking();
  expect(row?.cancelledByUser?.email).toBe(LEARNER.email);
  // Nothing was paid, so nothing is refunded.
  expect(row?.appointment?.payments.map((p) => p._count.refunds)).toEqual([0]);

  await mine.showTab("Cancelled");
  await expect(mine.booking(FREE_PLAN.title)).toBeVisible();
  await mine.showTab("Upcoming");
  await expect(mine.booking(FREE_PLAN.title)).toBeHidden();

  const theirPage = await anotherPerson();
  const theirSignIn = signInScreen(theirPage);
  await theirSignIn.open();
  await theirSignIn.signIn(EXPERT.email, PASSWORD);
  await expect(theirPage).toHaveURL(/\/dashboard\/consultant\//);

  const theirs = appointmentsScreen(theirPage);
  await theirs.open();
  await theirs.showTab("Cancelled");
  await expect(theirs.booking(FREE_PLAN.title)).toBeVisible();
  await expect(theirs.listed(LEARNER.name)).toBeVisible();
  await theirs.showTab("Upcoming");
  await expect(theirs.booking(FREE_PLAN.title)).toBeHidden();
});
