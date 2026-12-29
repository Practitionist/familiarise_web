import { appointmentsScreen } from "../screens/appointments";
import { expertProfileScreen } from "../screens/expert-profile";
import { payLinkScreen } from "../screens/pay-link";
import { requestsScreen } from "../screens/requests";
import { signInAs } from "../screens/sign-in";
import { openDatabase } from "../support/database";
import { showStandInSheet } from "../support/gateway";
import { journal } from "../support/ledger";
import { payAtCheckout } from "../support/paying";
import {
  PAID_REQUEST_EXPERT,
  PAID_REQUEST_PLAN,
  REQUEST_BUYER,
} from "../support/people";
import { expect, test } from "../support/test";

const db = openDatabase();
const { title, pricePaise } = PAID_REQUEST_PLAN;
const request = () =>
  db.consultation.findFirst({
    where: { consultationPlan: { title } },
    select: {
      status: true,
      appointment: {
        select: {
          occurrences: {
            select: { isTentative: true, completionStatus: true },
          },
          payments: {
            select: { id: true, paymentStatus: true, amountPaise: true },
          },
        },
      },
    },
  });
const statusOf = async () => (await request())?.status;

test.afterAll(() => db.$disconnect());

test("a learner asks for a paid session, and is asked for the money only after the expert says yes", async ({
  page,
  anotherPerson,
}) => {
  const expert = await db.expertProfile.findFirstOrThrow({
    where: { user: { email: PAID_REQUEST_EXPERT.email } },
    select: { id: true },
  });
  const home = await signInAs(page, REQUEST_BUYER);
  await page.goto(`/explore/experts/${expert.id}`);
  const profile = expertProfileScreen(page);
  await profile.requestTime(title, 0);
  await expect(profile.requestSent(title)).toBeVisible();
  await expect.poll(statusOf).toBe("PENDING");
  expect((await request())?.appointment?.payments).toEqual([]);

  const theirPage = await anotherPerson();
  await signInAs(theirPage, PAID_REQUEST_EXPERT, "expert");
  const inbox = requestsScreen(theirPage);
  await inbox.open();
  await inbox.approve(title);
  await expect(inbox.timesHeld).toContainText("The booking is confirmed once");

  // The time waits for the learner, and the order asks for the plan's price.
  await expect.poll(statusOf).toBe("APPROVED_PENDING_PAYMENT");
  await expect
    .poll(async () => (await request())?.appointment?.payments)
    .toMatchObject([
      { paymentStatus: "PENDING", amountPaise: BigInt(pricePaise) },
    ]);

  await showStandInSheet(page);
  await page.goto(home);
  const mine = appointmentsScreen(page);
  await mine.open();
  await mine.showTab("Needs you");
  await mine.payNow(title);
  const payLink = payLinkScreen(page);
  await expect(payLink.heading).toBeVisible();
  await expect(payLink.price).toContainText("₹1,000.00");
  await payAtCheckout(page, {
    amountPaise: pricePaise,
    booked: "Consultation Booking Confirmed!",
  });

  await expect.poll(statusOf).toBe("APPROVED");
  const booked = (await request())?.appointment;
  expect(booked?.occurrences).toEqual([
    { isTentative: false, completionStatus: "SCHEDULED" },
  ]);
  // The same order was paid: no second one was made.
  expect(booked?.payments).toMatchObject([
    { paymentStatus: "SUCCEEDED", amountPaise: BigInt(pricePaise) },
  ]);
  await expect
    .poll(() =>
      journal(db, { paymentId: booked?.payments[0]?.id, kind: "BOOKING" }),
    )
    .toEqual({
      GATEWAY_CLEARING: 100_000,
      EXPERT_PAYABLE: -80_000,
      PLATFORM_FEE: -20_000,
    });

  await page.goto(home);
  await mine.open();
  await mine.showTab("Upcoming");
  await expect(mine.booking(title)).toBeVisible();
});
