import { appointmentsScreen } from "../screens/appointments";
import { checkoutScreen } from "../screens/checkout";
import { expertProfileScreen } from "../screens/expert-profile";
import { rescheduleScreen } from "../screens/reschedule";
import { signInScreen } from "../screens/sign-in";
import { openDatabase } from "../support/database";
import {
  MOVABLE_PLAN,
  MOVING_EXPERT,
  MOVING_LEARNER,
  PASSWORD,
} from "../support/people";
import { expect, test } from "../support/test";

const db = openDatabase();
const booking = () =>
  db.consultation.findFirst({
    where: { consultationPlan: { title: MOVABLE_PLAN.title } },
    select: {
      status: true,
      appointment: {
        select: {
          occurrences: {
            select: {
              startsAt: true,
              completionStatus: true,
              isTentative: true,
            },
          },
          rescheduleRequests: {
            select: { status: true, initiatorRole: true },
          },
        },
      },
    },
  });

test.afterAll(() => db.$disconnect());

test("a learner moves a free booking to another time, and it is confirmed at once", async ({
  page,
}) => {
  const expert = await db.expertProfile.findFirstOrThrow({
    where: { user: { email: MOVING_EXPERT.email } },
    select: { id: true },
  });

  const signIn = signInScreen(page);
  await signIn.open();
  await signIn.signIn(MOVING_LEARNER.email, PASSWORD);
  await expect(page).toHaveURL(/\/dashboard\/consultee\//);

  await page.goto(`/explore/experts/${expert.id}`);
  await expertProfileScreen(page).bookOnLastFreeDay(MOVABLE_PLAN.title);
  await checkoutScreen(page).confirmFreeBooking();
  await expect(page).toHaveURL(/\/dashboard\/consultee\//);
  await expect.poll(async () => (await booking())?.status).toBe("APPROVED");
  const [booked] = (await booking())?.appointment?.occurrences ?? [];

  const mine = appointmentsScreen(page);
  await mine.open();
  await mine.reschedule(MOVABLE_PLAN.title);

  const picker = rescheduleScreen(page);
  await expect(picker.intro(MOVING_EXPERT.name)).toBeVisible();
  await picker.pickSaturdayNinePm();
  await expect(picker.oneTimePicked).toBeVisible();
  await picker.requestPickedTime();
  await expect(picker.confirmedNotice).toBeVisible();
  await expect(page).toHaveURL(/\/appointments$/);
  await mine.showTab("Upcoming");
  await expect(mine.listed("9:00 PM – 9:30 PM")).toBeVisible();

  const row = await booking();
  expect(row?.status).toBe("APPROVED");
  expect(row?.appointment?.rescheduleRequests).toEqual([
    { status: "AUTO_ACCEPTED", initiatorRole: "LEARNER" },
  ]);
  // One session, at the new time: the old one is gone.
  const sessions = row?.appointment?.occurrences ?? [];
  expect(sessions).toMatchObject([
    { completionStatus: "SCHEDULED", isTentative: false },
  ]);
  // Saturday 9:00 pm in India is 15:30 UTC, in the week that was booked.
  const movedTo = sessions[0].startsAt;
  expect(movedTo.getUTCDay()).toBe(6);
  expect(movedTo.toISOString()).toContain("T15:30:00");
  const daysLater =
    (movedTo.getTime() - booked.startsAt.getTime()) / 86_400_000;
  expect(daysLater).toBeGreaterThan(0);
  expect(daysLater).toBeLessThan(7);
});
