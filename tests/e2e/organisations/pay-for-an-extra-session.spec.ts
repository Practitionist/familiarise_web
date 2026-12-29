import { checkoutScreen } from "../screens/checkout";
import { expertProfileScreen } from "../screens/expert-profile";
import { extraSessionsScreen } from "../screens/extra-sessions";
import { organisationBillingScreen } from "../screens/organisation-billing";
import { organisationHomeScreen } from "../screens/organisation-home";
import { signInAs } from "../screens/sign-in";
import { openDatabase } from "../support/database";
import { showStandInSheet } from "../support/gateway";
import { journal, owedTo } from "../support/ledger";
import { payTheSheet } from "../support/paying";
import {
  EXTRA_EXPERT,
  EXTRA_MEMBER,
  EXTRA_PLAN,
  INVOICE_ORGANISATION,
  INVOICE_OWNER,
} from "../support/people";
import { expect, test } from "../support/test";

const db = openDatabase();
const { name, slug, creditBudgetPaise } = INVOICE_ORGANISATION;
/**
 * The session is ₹2,000 and 18% GST, ₹2,360. The program covers ₹1,360, so the member pays the
 * ₹1,000 left, 10% on top of it and the GST on that 10%: ₹1,118.
 */
const EXTRA_PAISE = 111_800;
const charge = () =>
  db.overageEvent.findFirstOrThrow({
    where: { payment: { user: { email: EXTRA_MEMBER.email } } },
    select: {
      chargeStatus: true,
      basePaise: true,
      surchargePaise: true,
      marginalPaise: true,
      payment: {
        select: {
          id: true,
          paymentStatus: true,
          amountPaise: true,
          parentPayment: {
            select: {
              id: true,
              paymentStatus: true,
              amountPaise: true,
              legs: { select: { source: true, amountPaise: true } },
            },
          },
        },
      },
    },
  });

test.afterAll(() => db.$disconnect());

test("a member's session goes past what the program covers: they are told before they book, and pay the rest themself", async ({
  page,
  anotherPerson,
}) => {
  const organisation = await db.organization.findUniqueOrThrow({
    where: { slug },
    select: { id: true },
  });
  const expert = await db.expertProfile.findFirstOrThrow({
    where: { user: { email: EXTRA_EXPERT.email } },
    select: { id: true },
  });
  await signInAs(page, EXTRA_MEMBER);
  await page.goto(`/explore/experts/${expert.id}`);
  await expertProfileScreen(page).bookOnLastFreeDay(EXTRA_PLAN.title);
  const checkout = checkoutScreen(page);
  await expect(checkout.summary).toContainText("₹2,360.00");
  await checkout.billTo(name);
  await expect(checkout.memberPays("₹1,118")).toBeVisible();
  await checkout.bookWith(name);
  await expect(page).toHaveURL(/\/dashboard\/learner\//);

  // The booking stands on the organisation's part; the member's part is a payment of its own.
  const owed = await charge();
  expect(owed).toMatchObject({
    chargeStatus: "PENDING",
    basePaise: BigInt(100_000),
    surchargePaise: BigInt(10_000),
    marginalPaise: BigInt(EXTRA_PAISE),
    payment: {
      paymentStatus: "PENDING",
      amountPaise: BigInt(EXTRA_PAISE),
      parentPayment: {
        paymentStatus: "SUCCEEDED",
        amountPaise: BigInt(creditBudgetPaise),
        legs: [
          { source: "INVOICE_ACCRUAL", amountPaise: BigInt(creditBudgetPaise) },
        ],
      },
    },
  });
  // The expert's share is of the whole ₹2,000; DISCOUNT stands in for the member's ₹1,000 until it comes.
  expect(
    await journal(db, {
      paymentId: owed.payment?.parentPayment?.id,
      kind: "BOOKING",
    }),
  ).toEqual({
    ORG_RECEIVABLE: creditBudgetPaise,
    DISCOUNT: 100_000,
    EXPERT_PAYABLE: -160_000,
    PLATFORM_FEE: -40_000,
    GST_PAYABLE: -36_000,
  });

  await showStandInSheet(page);
  const home = organisationHomeScreen(page);
  await home.open(organisation.id);
  await home.payWhatIOwe("₹1,118");
  const extra = extraSessionsScreen(page);
  await expect(extra.heading).toBeVisible();
  await expect(extra.charge(name)).toContainText("₹1,118");
  await extra.pay(name);
  await payTheSheet(page, EXTRA_PAISE);

  await expect(extra.settledNotice).toBeVisible();
  await expect(extra.nothingToPay).toBeVisible();
  const paid = await charge();
  expect(paid).toMatchObject({
    chargeStatus: "CHARGED",
    payment: {
      paymentStatus: "SUCCEEDED",
      // The organisation's part has not moved.
      parentPayment: { amountPaise: BigInt(creditBudgetPaise) },
    },
  });
  expect(
    await journal(db, {
      paymentId: paid.payment?.id,
      kind: "OVERAGE_MEMBER",
    }),
  ).toEqual({
    GATEWAY_CLEARING: EXTRA_PAISE,
    DISCOUNT: -100_000,
    PLATFORM_FEE: -10_000,
    GST_PAYABLE: -1_800,
  });

  // The owner is billed for the covered part alone.
  const ownersPage = await anotherPerson();
  await signInAs(ownersPage, INVOICE_OWNER);
  const billing = organisationBillingScreen(ownersPage);
  await billing.open(organisation.id);
  await billing.showNotInvoicedYet();
  await expect(billing.line("Session booked")).toHaveCount(1);
  await expect(billing.line("Session booked")).toContainText("₹1,360");
  expect(
    await owedTo(db, {
      kind: "ORG_RECEIVABLE",
      organizationId: organisation.id,
    }),
  ).toBe(-creditBudgetPaise);
});
