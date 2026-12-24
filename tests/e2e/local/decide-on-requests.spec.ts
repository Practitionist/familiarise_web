import { appointmentsScreen } from "../screens/appointments";
import { expertProfileScreen } from "../screens/expert-profile";
import { requestsScreen } from "../screens/requests";
import { signInScreen } from "../screens/sign-in";
import { openDatabase } from "../support/database";
import {
  APPROVED_PLAN,
  DECLINED_PLAN,
  PASSWORD,
  REQUEST_EXPERT,
  REQUESTING_LEARNER,
} from "../support/people";
import { expect, test } from "../support/test";

const db = openDatabase();
const request = (planTitle: string) =>
  db.consultation.findFirst({
    where: {
      consultationPlan: { title: planTitle },
      requestedBy: { user: { email: REQUESTING_LEARNER.email } },
    },
    select: {
      status: true,
      bookingSource: true,
      appointment: {
        select: {
          occurrences: {
            select: {
              isTentative: true,
              completionStatus: true,
              deletedAt: true,
            },
          },
          payments: { select: { id: true } },
        },
      },
    },
  });
const statusOf = async (planTitle: string) =>
  (await request(planTitle))?.status;

test.afterAll(() => db.$disconnect());

test("a learner requests two sessions, and the expert approves one and declines the other", async ({
  page,
  anotherPerson,
}) => {
  const expert = await db.expertProfile.findFirstOrThrow({
    where: { user: { email: REQUEST_EXPERT.email } },
    select: { id: true },
  });

  const signIn = signInScreen(page);
  await signIn.open();
  await signIn.signIn(REQUESTING_LEARNER.email, PASSWORD);
  await expect(page).toHaveURL(/\/dashboard\/consultee\//);
  const dashboard = page.url();

  const profile = expertProfileScreen(page);
  for (const [freeDay, plan] of [APPROVED_PLAN, DECLINED_PLAN].entries()) {
    // A fresh visit each time, so no earlier notice covers the dialog.
    await page.goto(`/explore/experts/${expert.id}`);
    await profile.requestTime(plan.title, freeDay);
    await expect(profile.requestSent(plan.title)).toBeVisible();

    await expect.poll(() => statusOf(plan.title)).toBe("PENDING");
    const held = await request(plan.title);
    expect(held?.bookingSource).toBe("REQUEST_SUBMITTED");
    expect(held?.appointment?.occurrences.map((o) => o.isTentative)).toEqual([
      true,
    ]);
  }

  const theirPage = await anotherPerson();
  const theirSignIn = signInScreen(theirPage);
  await theirSignIn.open();
  await theirSignIn.signIn(REQUEST_EXPERT.email, PASSWORD);
  await expect(theirPage).toHaveURL(/\/dashboard\/consultant\//);

  const inbox = requestsScreen(theirPage);
  await inbox.open();
  await expect(inbox.row(APPROVED_PLAN.title)).toContainText(
    REQUESTING_LEARNER.name,
  );
  await expect(inbox.row(DECLINED_PLAN.title)).toContainText(
    REQUESTING_LEARNER.name,
  );

  await inbox.approve(APPROVED_PLAN.title);
  await expect(inbox.booked).toContainText("The learner has been told.");
  await expect.poll(() => statusOf(APPROVED_PLAN.title)).toBe("APPROVED");
  await inbox.closeBooked();
  await expect(inbox.row(APPROVED_PLAN.title)).toBeHidden();

  await inbox.decline(DECLINED_PLAN.title, REQUESTING_LEARNER.name);
  await expect(inbox.nothingToAnswer).toBeVisible();
  await expect.poll(() => statusOf(DECLINED_PLAN.title)).toBe("REJECTED");

  // The approved time is booked, the declined one is released, and nothing was charged.
  const approved = await request(APPROVED_PLAN.title);
  expect(approved?.appointment?.occurrences).toEqual([
    { isTentative: false, completionStatus: "SCHEDULED", deletedAt: null },
  ]);
  expect(approved?.appointment?.payments).toEqual([]);
  const declined = await request(DECLINED_PLAN.title);
  expect(declined?.appointment?.occurrences).toEqual([
    {
      isTentative: false,
      completionStatus: "CANCELLED",
      deletedAt: expect.any(Date),
    },
  ]);
  expect(declined?.appointment?.payments).toEqual([]);

  await page.goto(dashboard);
  const mine = appointmentsScreen(page);
  await mine.open();
  await mine.showTab("Upcoming");
  await expect(mine.booking(APPROVED_PLAN.title)).toBeVisible();
  await expect(mine.booking(DECLINED_PLAN.title)).toBeHidden();
  await mine.showTab("Cancelled");
  await expect(mine.booking(DECLINED_PLAN.title)).toBeVisible();
  await expect(mine.listed("The expert declined this request.")).toBeVisible();
  await expect(mine.booking(APPROVED_PLAN.title)).toBeHidden();
});
