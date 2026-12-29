import { appointmentDetailScreen } from "../screens/appointment-detail";
import { appointmentsScreen } from "../screens/appointments";
import { checkoutScreen } from "../screens/checkout";
import { expertProfileScreen } from "../screens/expert-profile";
import { organisationBillingScreen } from "../screens/organisation-billing";
import { signInAs } from "../screens/sign-in";
import { openDatabase } from "../support/database";
import { journal, owedTo } from "../support/ledger";
import {
  WALLET_EXPERT,
  WALLET_MEMBER,
  WALLET_ORGANISATION,
  WALLET_OWNER,
  WALLET_PLAN,
} from "../support/people";
import { expect, test } from "../support/test";

const db = openDatabase();
const { name, slug, walletPaise } = WALLET_ORGANISATION;
/** ₹1,000 and 18% GST. */
const PRICE_WITH_GST = 118_000;
const payments = () =>
  db.payment.findMany({
    where: { user: { email: WALLET_MEMBER.email } },
    select: {
      id: true,
      paymentStatus: true,
      amountPaise: true,
      taxAmountPaise: true,
      legs: {
        select: { source: true, amountPaise: true },
        orderBy: { createdAt: "asc" },
      },
      refunds: { select: { status: true, amountPaise: true } },
    },
  });

test.afterAll(() => db.$disconnect());

test("a member books on the organisation's wallet, the owner sees it spent, and cancelling puts it back", async ({
  page,
  anotherPerson,
}) => {
  const organisation = await db.organization.findUniqueOrThrow({
    where: { slug },
    select: { id: true, billingAccountId: true },
  });
  const expert = await db.expertProfile.findFirstOrThrow({
    where: { user: { email: WALLET_EXPERT.email } },
    select: { id: true },
  });
  /** What the wallet's stored balance says, and what the ledger adds up to. */
  const wallet = async () => {
    const account = await db.billingAccount.findUniqueOrThrow({
      where: { ownerOrgId: organisation.id },
      select: { walletBalancePaise: true },
    });
    return {
      stored: Number(account.walletBalancePaise),
      ledger: await owedTo(db, {
        kind: "WALLET",
        organizationId: organisation.id,
      }),
    };
  };
  expect(await wallet()).toEqual({ stored: walletPaise, ledger: walletPaise });

  await signInAs(page, WALLET_MEMBER);
  await page.goto(`/explore/experts/${expert.id}`);
  await expertProfileScreen(page).bookOnLastFreeDay(WALLET_PLAN.title);
  const checkout = checkoutScreen(page);
  await expect(checkout.summary).toContainText("₹1,180.00");
  await checkout.billTo(name);
  await expect(checkout.paidBy(name)).toBeVisible();
  await checkout.bookWith(name);
  await expect(page).toHaveURL(/\/dashboard\/learner\//);

  const [booked, ...others] = await payments();
  expect(others).toEqual([]);
  expect(booked).toMatchObject({
    paymentStatus: "SUCCEEDED",
    amountPaise: BigInt(PRICE_WITH_GST),
    taxAmountPaise: BigInt(18_000),
    legs: [{ source: "WALLET", amountPaise: BigInt(PRICE_WITH_GST) }],
    refunds: [],
  });
  expect(await journal(db, { paymentId: booked.id, kind: "BOOKING" })).toEqual({
    WALLET: PRICE_WITH_GST,
    EXPERT_PAYABLE: -80_000,
    PLATFORM_FEE: -20_000,
    GST_PAYABLE: -18_000,
  });
  expect(await wallet()).toEqual({ stored: 382_000, ledger: 382_000 });

  const ownersPage = await anotherPerson();
  await signInAs(ownersPage, WALLET_OWNER);
  const billing = organisationBillingScreen(ownersPage);
  await billing.open(organisation.id);
  await expect(billing.balance).toHaveText("₹3,820");
  await expect(billing.line("A session was booked")).toContainText("−₹1,180");

  const mine = appointmentsScreen(page);
  await mine.openInOrganisation(organisation.id, WALLET_PLAN.title);
  await appointmentDetailScreen(page).askToCancel();
  await expect(mine.cancelDialog).toContainText(
    "Your organisation is credited ~₹1,180.00 (100%). Your organisation's balance is restored; nothing was charged to you.",
  );
  await mine.confirmCancel();
  await expect(mine.cancelledNotice).toBeVisible();

  await expect
    .poll(async () => (await payments())[0].refunds)
    .toEqual([{ status: "SUCCEEDED", amountPaise: BigInt(PRICE_WITH_GST) }]);
  await expect
    .poll(wallet)
    .toEqual({ stored: walletPaise, ledger: walletPaise });
  expect(
    await owedTo(db, { kind: "EXPERT_PAYABLE", expertProfileId: expert.id }),
  ).toBe(0);

  await billing.open(organisation.id);
  await expect(billing.balance).toHaveText("₹5,000");
  await expect(billing.line("Refund or chargeback")).toContainText("₹1,180");
});
