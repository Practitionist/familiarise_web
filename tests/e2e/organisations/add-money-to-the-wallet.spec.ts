import { checkoutScreen } from "../screens/checkout";
import { organisationBillingScreen } from "../screens/organisation-billing";
import { signInAs } from "../screens/sign-in";
import { openDatabase } from "../support/database";
import { payOrder, showStandInSheet } from "../support/gateway";
import { journal, owedTo } from "../support/ledger";
import { TOP_UP_ORGANISATION, TOP_UP_OWNER } from "../support/people";
import { expect, test } from "../support/test";

const db = openDatabase();
const AMOUNT_PAISE = 500_000;
const organisation = () =>
  db.organization.findUniqueOrThrow({
    where: { slug: TOP_UP_ORGANISATION.slug },
    select: {
      id: true,
      billingAccount: {
        select: {
          walletBalancePaise: true,
          walletTopUps: {
            select: {
              status: true,
              amountPaise: true,
              clientIdempotencyKey: true,
              gatewayPaymentId: true,
            },
          },
        },
      },
    },
  });
const topUp = async () =>
  (await organisation()).billingAccount?.walletTopUps[0];

test.afterAll(() => db.$disconnect());

test("an owner pays into the wallet and closes the page, and the gateway's event alone puts the money there", async ({
  page,
  context,
}) => {
  const { id } = await organisation();
  await signInAs(page, TOP_UP_OWNER);
  await showStandInSheet(page);
  const billing = organisationBillingScreen(page);
  await billing.open(id);
  await expect(billing.balance).toHaveText("₹0");
  await billing.addMoney("5000");

  const { gatewaySheet } = checkoutScreen(page);
  await expect(gatewaySheet).toHaveText(
    new RegExp(String.raw`^order_\w+ ${AMOUNT_PAISE}$`),
  );
  const [orderId] = (await gatewaySheet.innerText()).split(" ");
  // Nothing is in the wallet until the money is taken.
  expect(await topUp()).toMatchObject({ status: "PENDING" });
  expect(await owedTo(db, { kind: "WALLET", organizationId: id })).toBe(0);

  await page.close();
  const gatewayPaymentId = await payOrder(orderId);

  await expect.poll(async () => (await topUp())?.status).toBe("CONFIRMED");
  const paid = await topUp();
  expect(paid).toMatchObject({
    amountPaise: BigInt(AMOUNT_PAISE),
    gatewayPaymentId,
  });
  expect(
    await journal(db, {
      idempotencyKey: `topup:${paid?.clientIdempotencyKey}`,
    }),
  ).toEqual({ GATEWAY_CLEARING: AMOUNT_PAISE, WALLET: -AMOUNT_PAISE });
  // The balance the screen reads and the ledger agree.
  expect((await organisation()).billingAccount?.walletBalancePaise).toBe(
    BigInt(AMOUNT_PAISE),
  );
  expect(await owedTo(db, { kind: "WALLET", organizationId: id })).toBe(
    AMOUNT_PAISE,
  );

  const later = organisationBillingScreen(await context.newPage());
  await later.open(id);
  await expect(later.balance).toHaveText("₹5,000");
  await expect(later.line("You added money")).toContainText("₹5,000");
  await later.showPaymentsMade();
  await expect(later.line("₹5,000")).toContainText("Added");
});
