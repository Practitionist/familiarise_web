import { appointmentsScreen } from "../screens/appointments";
import { checkoutScreen } from "../screens/checkout";
import { signInAs } from "../screens/sign-in";
import { webinarPageScreen } from "../screens/webinar-page";
import { openDatabase } from "../support/database";
import { refundedAtGateway, showStandInSheet } from "../support/gateway";
import { owedToExpert } from "../support/ledger";
import { payAtCheckout } from "../support/paying";
import {
  PAID_WEBINAR,
  PAID_WEBINAR_HOST,
  WEBINAR_BUYER,
} from "../support/people";
import { expect, test } from "../support/test";

const db = openDatabase();
const PRICE = BigInt(PAID_WEBINAR.pricePaise);
const webinar = () =>
  db.webinar.findFirstOrThrow({
    where: { webinarPlan: { title: PAID_WEBINAR.title } },
    select: {
      status: true,
      appointment: {
        select: {
          participants: {
            where: { user: { email: WEBINAR_BUYER.email } },
            select: { status: true },
          },
          payments: {
            select: {
              paymentStatus: true,
              amountPaise: true,
              gatewayPaymentId: true,
              refunds: { select: { status: true, amountPaise: true } },
            },
          },
        },
      },
    },
  });
const payment = async () => (await webinar()).appointment?.payments[0];

test.afterAll(() => db.$disconnect());

test("a webinar buyer can no longer leave hours before it, but gets everything back when the expert cancels", async ({
  page,
  anotherPerson,
}) => {
  const plan = await db.webinarPlan.findFirstOrThrow({
    where: { title: PAID_WEBINAR.title },
    select: { id: true },
  });
  const host = await db.expertProfile.findFirstOrThrow({
    where: { user: { email: PAID_WEBINAR_HOST.email } },
    select: { id: true },
  });
  const home = await signInAs(page, WEBINAR_BUYER);

  await showStandInSheet(page);
  const webinarPage = webinarPageScreen(page);
  await webinarPage.open(plan.id);
  await webinarPage.register();
  await expect(checkoutScreen(page).webinarSummary).toContainText("₹800.00");
  await payAtCheckout(page, {
    amountPaise: PAID_WEBINAR.pricePaise,
    booked: "Webinar Registration Complete!",
  });
  expect(await payment()).toMatchObject({
    paymentStatus: "SUCCEEDED",
    amountPaise: PRICE,
    refunds: [],
  });
  await expect.poll(() => owedToExpert(db, host.id)).toBe(64_000);

  await page.goto(home);
  const mine = appointmentsScreen(page);
  await mine.open();
  await mine.askToLeave(PAID_WEBINAR.title);
  await expect(mine.leaveDialog).toContainText(
    "this seat can no longer be refunded",
  );
  await expect(mine.leaveButton).toBeDisabled();
  await mine.stay();

  const theirPage = await anotherPerson();
  await signInAs(theirPage, PAID_WEBINAR_HOST, "expert");
  const theirs = appointmentsScreen(theirPage);
  await theirs.open();
  await theirs.askToCancel(PAID_WEBINAR.title);
  await expect(theirs.cancelDialog).toContainText(
    "Cancelling this event refunds all 1 attendee in full — ~₹800.00 in total.",
  );
  await theirs.confirmCancelAndRefund();
  await expect(theirs.cancelledNotice).toBeVisible();

  await expect
    .poll(async () => (await payment())?.refunds)
    .toEqual([{ status: "SUCCEEDED", amountPaise: PRICE }]);
  expect((await webinar()).status).toBe("CANCELLED");
  await expect
    .poll(async () => (await webinar()).appointment?.participants)
    .toEqual([{ status: "REFUNDED" }]);
  expect(
    await refundedAtGateway((await payment())?.gatewayPaymentId ?? ""),
  ).toEqual([PAID_WEBINAR.pricePaise]);
  await expect.poll(() => owedToExpert(db, host.id)).toBe(0);

  await page.goto(home);
  await mine.open();
  await mine.showTab("Cancelled");
  await expect(mine.booking(PAID_WEBINAR.title)).toBeVisible();
  await expect(mine.listed("₹800.00 refunded")).toBeVisible();
});
