import { formatInTimeZone } from "date-fns-tz";

import { appointmentDetailScreen } from "../screens/appointment-detail";
import { appointmentsScreen } from "../screens/appointments";
import { checkoutScreen } from "../screens/checkout";
import { classPageScreen } from "../screens/class-page";
import { signInScreen } from "../screens/sign-in";
import { openDatabase } from "../support/database";
import { CLASS_LEARNER, FREE_CLASS, PASSWORD } from "../support/people";
import { expect, test } from "../support/test";

const db = openDatabase();
const inThisClass = { class: { classPlan: { title: FREE_CLASS.title } } };
const seat = () =>
  db.appointmentParticipant.findFirst({
    where: {
      user: { email: CLASS_LEARNER.email },
      appointment: inThisClass,
    },
    select: {
      role: true,
      status: true,
      sessionsSold: true,
      payment: { select: { amountPaise: true, paymentStatus: true } },
    },
  });

test.afterAll(() => db.$disconnect());

test("a learner joins a free class and finds its sessions in their bookings", async ({
  page,
}) => {
  const plan = await db.classPlan.findFirstOrThrow({
    where: { title: FREE_CLASS.title },
    select: { id: true },
  });
  const sessions = await db.appointmentOccurrence.findMany({
    where: { appointment: inThisClass },
    orderBy: { startsAt: "asc" },
    select: { startsAt: true },
  });
  expect(sessions).toHaveLength(FREE_CLASS.totalSessions);
  expect(await seat()).toBeNull();

  const signIn = signInScreen(page);
  await signIn.open();
  await signIn.signIn(CLASS_LEARNER.email, PASSWORD);
  await expect(page).toHaveURL(/\/dashboard\/learner\//);

  const classPage = classPageScreen(page);
  await classPage.open(plan.id);
  await expect(classPage.heading(FREE_CLASS.title)).toBeVisible();
  await classPage.register();

  const checkout = checkoutScreen(page);
  await expect(page).toHaveURL(/\/checkout\/plans\/class\//);
  await expect(checkout.planTitle(FREE_CLASS.title)).toBeVisible();
  await expect(checkout.classDetails).toContainText(
    "4 total sessions (4 hours)",
  );
  await checkout.confirmFreeBooking();
  await expect(page).toHaveURL(/\/dashboard\/learner\//);

  await expect.poll(async () => (await seat())?.status).toBe("CONFIRMED");
  expect(await seat()).toEqual({
    role: "LEARNER",
    status: "CONFIRMED",
    sessionsSold: [1, 2, 3, 4],
    payment: { amountPaise: BigInt(0), paymentStatus: "SUCCEEDED" },
  });

  const mine = appointmentsScreen(page);
  await mine.open();
  await mine.showTab("Upcoming");
  await expect(mine.booking(FREE_CLASS.title)).toBeVisible();
  await expect(mine.listed("0 of 4 sessions done")).toBeVisible();
  await mine.openDetails(FREE_CLASS.title);

  const detail = appointmentDetailScreen(page);
  await expect(detail.heading(FREE_CLASS.title)).toBeVisible();
  // Each row says the day of its session in India, and the session's number.
  await expect(detail.sessions).toHaveText(
    sessions.map(({ startsAt }, i) => {
      const day = formatInTimeZone(startsAt, "Asia/Kolkata", "EEEE d MMMM");
      return new RegExp(`${day}.*Session ${i + 1}`);
    }),
  );
});
