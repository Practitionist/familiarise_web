import { appointmentsScreen } from "../screens/appointments";
import { checkoutScreen } from "../screens/checkout";
import { classPageScreen } from "../screens/class-page";
import { signInAs } from "../screens/sign-in";
import { openDatabase } from "../support/database";
import { refundedAtGateway, showStandInSheet } from "../support/gateway";
import { journal, owedToExpert } from "../support/ledger";
import { payAtCheckout } from "../support/paying";
import { CLASS_BUYER, PAID_CLASS, PAID_CLASS_HOST } from "../support/people";
import { expect, test } from "../support/test";

const db = openDatabase();
const seat = () =>
  db.appointmentParticipant.findFirstOrThrow({
    where: {
      user: { email: CLASS_BUYER.email },
      appointment: { class: { classPlan: { title: PAID_CLASS.title } } },
    },
    select: {
      status: true,
      sessionsSold: true,
      payment: {
        select: {
          id: true,
          paymentStatus: true,
          amountPaise: true,
          gatewayPaymentId: true,
          refunds: { select: { status: true, amountPaise: true } },
        },
      },
    },
  });

test.afterAll(() => db.$disconnect());

test("a learner buys a class seat, then leaves it: half of the session that is hours away comes back, and all of the others", async ({
  page,
}) => {
  const plan = await db.classPlan.findFirstOrThrow({
    where: { title: PAID_CLASS.title },
    select: { id: true },
  });
  const host = await db.expertProfile.findFirstOrThrow({
    where: { user: { email: PAID_CLASS_HOST.email } },
    select: { id: true },
  });
  const home = await signInAs(page, CLASS_BUYER);

  await showStandInSheet(page);
  const classPage = classPageScreen(page);
  await classPage.open(plan.id);
  await classPage.register();
  await expect(checkoutScreen(page).classSummary).toContainText("₹2,000.00");
  await payAtCheckout(page, {
    amountPaise: PAID_CLASS.pricePaise,
    booked: "Class Enrollment Complete!",
  });

  await expect.poll(async () => (await seat()).status).toBe("CONFIRMED");
  const { payment: paid, ...taken } = await seat();
  expect(taken).toEqual({ status: "CONFIRMED", sessionsSold: [1, 2, 3, 4] });
  expect(paid).toMatchObject({
    paymentStatus: "SUCCEEDED",
    amountPaise: BigInt(PAID_CLASS.pricePaise),
    refunds: [],
  });
  // ₹2,000 came in: ₹1,600 is the expert's and ₹400 the platform's.
  await expect
    .poll(() => journal(db, { paymentId: paid?.id, kind: "BOOKING" }))
    .toEqual({
      GATEWAY_CLEARING: 200_000,
      EXPERT_PAYABLE: -160_000,
      PLATFORM_FEE: -40_000,
    });

  await page.goto(home);
  const mine = appointmentsScreen(page);
  await mine.open();
  await expect(mine.booking(PAID_CLASS.title)).toBeVisible();
  await mine.askToLeave(PAID_CLASS.title);
  // Each session is worth ₹500: ₹250 for the one in 12 hours, ₹1,500 for the three after it.
  await expect(mine.leaveDialog).toContainText(
    "Leaving now refunds ₹1,750.00 for the 4 remaining sessions.",
  );
  await mine.confirmLeave();
  await expect(mine.leftNotice).toBeVisible();

  await expect
    .poll(async () => (await seat()).payment?.refunds)
    .toEqual([{ status: "SUCCEEDED", amountPaise: BigInt(175_000) }]);
  // A refund that ends a seat marks it, whether all or part of the price came back.
  await expect.poll(async () => (await seat()).status).toBe("REFUNDED");
  expect(await refundedAtGateway(paid?.gatewayPaymentId ?? "")).toEqual([
    175_000,
  ]);
  await expect
    .poll(() => journal(db, { paymentId: paid?.id, kind: "REFUND" }))
    .toEqual({
      GATEWAY_CLEARING: -175_000,
      EXPERT_PAYABLE: 140_000,
      PLATFORM_FEE: 35_000,
    });
  // The expert keeps 80% of the ₹250 that did not come back.
  expect(await owedToExpert(db, host.id)).toBe(20_000);

  // Coming back later, the learner finds the seat among the ended ones, with what came back.
  await page.goto(home);
  await mine.open();
  await mine.showTab("Cancelled");
  await expect(mine.booking(PAID_CLASS.title)).toBeVisible();
  await expect(mine.listed("₹1,750.00 refunded")).toBeVisible();
});
