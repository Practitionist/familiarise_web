import { appointmentsScreen } from "../screens/appointments";
import { checkoutScreen } from "../screens/checkout";
import { expertProfileScreen } from "../screens/expert-profile";
import { signInScreen } from "../screens/sign-in";
import { openDatabase } from "../support/database";
import {
  payOrder,
  refundedAtGateway,
  showStandInSheet,
} from "../support/gateway";
import {
  BUYING_LEARNER,
  PAID_EXPERT,
  PASSWORD,
  REFUNDABLE_PLAN,
} from "../support/people";
import { expect, test } from "../support/test";

const db = openDatabase();
const PRICE = BigInt(REFUNDABLE_PLAN.pricePaise);
const booking = () =>
  db.consultation.findFirst({
    where: { consultationPlan: { title: REFUNDABLE_PLAN.title } },
    select: {
      status: true,
      appointment: {
        select: {
          occurrences: { select: { isTentative: true } },
          payments: {
            select: {
              paymentStatus: true,
              amountPaise: true,
              refunds: { select: { status: true, amountPaise: true } },
            },
          },
        },
      },
    },
  });
const payment = async () => (await booking())?.appointment?.payments[0];

/** What the books say the platform owes this expert, in paise. */
async function owedToExpert(expertProfileId: string): Promise<number> {
  const entries = await db.ledgerEntry.findMany({
    where: { account: { kind: "EXPERT_PAYABLE", expertProfileId } },
    select: { direction: true, amountPaise: true },
  });
  return entries.reduce(
    (owed, { direction, amountPaise }) =>
      owed + (direction === "CREDIT" ? 1 : -1) * Number(amountPaise),
    0,
  );
}

test.afterAll(() => db.$disconnect());

test("a learner pays and closes the page, the gateway's event confirms the booking, and cancelling returns the money once", async ({
  page,
  context,
}) => {
  const expert = await db.expertProfile.findFirstOrThrow({
    where: { user: { email: PAID_EXPERT.email } },
    select: { id: true },
  });
  const signIn = signInScreen(page);
  await signIn.open();
  await signIn.signIn(BUYING_LEARNER.email, PASSWORD);
  await expect(page).toHaveURL(/\/dashboard\/consultee\//);
  const home = page.url();

  await showStandInSheet(page);
  await page.goto(`/explore/experts/${expert.id}`);
  await expertProfileScreen(page).bookOnLastFreeDay(REFUNDABLE_PLAN.title);
  const checkout = checkoutScreen(page);
  await checkout.chooseBillingState("Karnataka");
  await checkout.payButton.click();

  // The sheet asks for the plan's price; until it is paid the time is only held.
  await expect(checkout.gatewaySheet).toHaveText(
    new RegExp(String.raw`^order_\w+ ${REFUNDABLE_PLAN.pricePaise}$`),
  );
  const [orderId] = (await checkout.gatewaySheet.innerText()).split(" ");
  const held = await booking();
  expect(held?.status).toBe("PENDING");
  expect(held?.appointment?.occurrences).toEqual([{ isTentative: true }]);
  expect(held?.appointment?.payments[0]?.paymentStatus).toBe("PENDING");

  // The page is gone before it could report anything back.
  await page.close();
  const gatewayPaymentId = await payOrder(orderId);

  await expect
    .poll(async () => (await payment())?.paymentStatus)
    .toBe("SUCCEEDED");
  await expect.poll(async () => (await booking())?.status).toBe("APPROVED");
  const paid = await booking();
  expect(paid?.appointment?.occurrences).toEqual([{ isTentative: false }]);
  expect(paid?.appointment?.payments).toEqual([
    {
      paymentStatus: "SUCCEEDED",
      amountPaise: PRICE,
      refunds: [],
    },
  ]);

  // The expert's share is on the books once the money is.
  await expect.poll(() => owedToExpert(expert.id)).toBeGreaterThan(0);

  const later = await context.newPage();
  await later.goto(home);
  const mine = appointmentsScreen(later);
  await mine.open();
  await expect(mine.booking(REFUNDABLE_PLAN.title)).toBeVisible();

  await mine.askToCancel(REFUNDABLE_PLAN.title);
  await expect(mine.cancelDialog).toContainText("You paid ₹1,200.00");
  await expect(mine.cancelDialog).toContainText("returns 100% of it");
  await mine.confirmCancel();
  await expect(mine.cancelledNotice).toBeVisible();

  await expect.poll(async () => (await booking())?.status).toBe("CANCELLED");
  await expect
    .poll(async () => (await payment())?.refunds)
    .toEqual([{ status: "SUCCEEDED", amountPaise: PRICE }]);
  expect(await refundedAtGateway(gatewayPaymentId)).toEqual([
    REFUNDABLE_PLAN.pricePaise,
  ]);

  // A session that was refunded in full earns the expert nothing.
  await expect.poll(() => owedToExpert(expert.id)).toBe(0);
});
