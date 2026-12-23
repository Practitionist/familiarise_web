import { appointmentsScreen } from "../screens/appointments";
import { checkoutScreen } from "../screens/checkout";
import { signInScreen } from "../screens/sign-in";
import { webinarPageScreen } from "../screens/webinar-page";
import { openDatabase } from "../support/database";
import {
  FREE_WEBINAR,
  WEBINAR_HOST,
  PASSWORD,
  WEBINAR_LEARNER,
} from "../support/people";
import { expect, test } from "../support/test";

const db = openDatabase();
const seat = () =>
  db.appointmentParticipant.findFirst({
    where: {
      user: { email: WEBINAR_LEARNER.email },
      appointment: { webinar: { webinarPlan: { title: FREE_WEBINAR.title } } },
    },
    select: {
      status: true,
      removedByUserId: true,
      payment: {
        select: {
          amountPaise: true,
          paymentStatus: true,
          _count: { select: { refunds: true } },
        },
      },
    },
  });

test.afterAll(() => db.$disconnect());

test("a learner takes a free webinar seat, finds it in their bookings and leaves it", async ({
  page,
}) => {
  const plan = await db.webinarPlan.findFirstOrThrow({
    where: { title: FREE_WEBINAR.title },
    select: { id: true },
  });

  const signIn = signInScreen(page);
  await signIn.open();
  await signIn.signIn(WEBINAR_LEARNER.email, PASSWORD);
  await expect(page).toHaveURL(/\/dashboard\/consultee\//);

  const webinar = webinarPageScreen(page);
  await webinar.open(plan.id);
  await expect(webinar.heading(FREE_WEBINAR.title)).toBeVisible();
  await webinar.register();

  const checkout = checkoutScreen(page);
  await expect(checkout.planTitle(FREE_WEBINAR.title)).toBeVisible();
  await checkout.confirmFreeBooking();
  await expect(page).toHaveURL(/\/dashboard\/consultee\//);
  await expect.poll(async () => (await seat())?.status).toBe("CONFIRMED");
  const taken = await seat();
  expect(taken?.payment?.paymentStatus).toBe("SUCCEEDED");
  expect(Number(taken?.payment?.amountPaise)).toBe(0);

  const mine = appointmentsScreen(page);
  await mine.open();
  await expect(mine.booking(FREE_WEBINAR.title)).toBeVisible();
  await expect(mine.listed(WEBINAR_HOST.name)).toBeVisible();

  await mine.askToLeave(FREE_WEBINAR.title);
  await expect(mine.leaveDialog).toContainText("there is nothing to refund");
  await mine.confirmLeave();
  await expect(mine.leftNotice).toBeVisible();

  await expect.poll(async () => (await seat())?.status).toBe("CANCELLED");
  const left = await seat();
  // Their own leave, not a removal, so they are not blocked from the event.
  expect(left?.removedByUserId).toBeNull();
  // Nothing was paid, so nothing is refunded.
  expect(left?.payment?._count.refunds).toBe(0);

  await mine.showTab("Cancelled");
  await expect(mine.booking(FREE_WEBINAR.title)).toBeVisible();
  await expect(
    mine.listed("Your place on this event was released"),
  ).toBeVisible();
  await mine.showTab("Upcoming");
  await expect(mine.booking(FREE_WEBINAR.title)).toBeHidden();
});
