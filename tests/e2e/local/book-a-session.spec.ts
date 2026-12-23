import { checkoutScreen } from "../screens/checkout";
import { exploreExpertsScreen } from "../screens/explore-experts";
import { expertProfileScreen } from "../screens/expert-profile";
import { signInScreen } from "../screens/sign-in";
import { openDatabase } from "../support/database";
import { EXPERT, LEARNER, PAID_PLAN, PASSWORD } from "../support/people";
import { expect, test } from "../support/test";

const db = openDatabase();
const byLearner = { user: { email: LEARNER.email } };
const paidConsultations = () =>
  db.consultation.count({
    where: { consultationPlan: { title: PAID_PLAN.title } },
  });

test.afterAll(() => db.$disconnect());

test("a visitor finds an expert and reaches the checkout summary, which holds nothing", async ({
  page,
}) => {
  const directory = exploreExpertsScreen(page);
  await directory.open();
  await directory.openExpert(EXPERT.name);

  const profile = expertProfileScreen(page);
  await expect(profile.heading(EXPERT.name)).toBeVisible();
  await profile.bookFirstFreeTime(PAID_PLAN.title);

  // Paying needs an account; the chosen plan and time come back after sign-in.
  await signInScreen(page).signIn(LEARNER.email, PASSWORD);

  const checkout = checkoutScreen(page);
  await expect(page).toHaveURL(/\/checkout\/plans\/consultation\//);
  await expect(checkout.planTitle(PAID_PLAN.title)).toBeVisible();
  await expect(checkout.summary).toContainText("Session Fee");
  await expect(checkout.summary).toContainText("₹1,500.00");
  await expect(checkout.payButton).toBeEnabled();

  expect(await paidConsultations()).toBe(0);
  // Free bookings by other journeys leave zero-amount rows for this learner.
  expect(
    await db.payment.count({
      where: { ...byLearner, amountPaise: { gt: 0 } },
    }),
  ).toBe(0);
});
