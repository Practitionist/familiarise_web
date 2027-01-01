import {
  organisationBillingScreen,
  organisationInvoiceScreen,
} from "../screens/organisation-billing";
import { signInAs } from "../screens/sign-in";
import { openDatabase } from "../support/database";
import { showStandInSheet } from "../support/gateway";
import { journal, owedTo } from "../support/ledger";
import { payTheSheet } from "../support/paying";
import {
  BILLED_ORGANISATION,
  BILLED_OWNER,
  ISSUED_INVOICE,
} from "../support/people";
import { expect, test } from "../support/test";

const db = openDatabase();
const { invoiceNumber, subtotalPaise, igstPaise } = ISSUED_INVOICE;
const TOTAL_PAISE = subtotalPaise + igstPaise;
const invoice = () =>
  db.organizationInvoice.findFirstOrThrow({
    where: { invoiceNumber, organization: { slug: BILLED_ORGANISATION.slug } },
    select: {
      id: true,
      organizationId: true,
      status: true,
      paidAt: true,
      receipts: { select: { amountPaise: true } },
    },
  });

test.afterAll(() => db.$disconnect());

test("an owner pays the organisation's invoice online, and it reads paid at once", async ({
  page,
}) => {
  const { id, organizationId } = await invoice();
  /** What the organisation still owes: a receivable is the platform's, so the ledger holds it as a debit. */
  const stillOwed = async () =>
    0 - (await owedTo(db, { kind: "ORG_RECEIVABLE", organizationId }));
  expect(await stillOwed()).toBe(TOTAL_PAISE);

  await signInAs(page, BILLED_OWNER);
  await showStandInSheet(page);
  const billing = organisationBillingScreen(page);
  await billing.open(organizationId);
  await billing.openInvoice(invoiceNumber);
  const screen = organisationInvoiceScreen(page);
  await expect(screen.heading(invoiceNumber)).toBeVisible();
  await expect(screen.status("To pay")).toBeVisible();
  await screen.pay("₹11,800.00");
  await payTheSheet(page, TOTAL_PAISE);

  await expect(screen.paidNotice(invoiceNumber)).toBeVisible();
  await expect(screen.status("Paid")).toBeVisible();
  await expect(screen.payButton).toBeHidden();

  expect(await invoice()).toMatchObject({
    status: "PAID",
    paidAt: expect.any(Date),
    receipts: [{ amountPaise: BigInt(TOTAL_PAISE) }],
  });
  expect(await journal(db, { idempotencyKey: `invoicepaid:${id}` })).toEqual({
    GATEWAY_CLEARING: TOTAL_PAISE,
    ORG_RECEIVABLE: -TOTAL_PAISE,
  });
  expect(await stillOwed()).toBe(0);
});
