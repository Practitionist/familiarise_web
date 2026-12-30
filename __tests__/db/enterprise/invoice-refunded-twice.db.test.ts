/**
 * A gateway refund of money a later invoice already used as credit, on real Postgres: the invoice it paid is due again
 * for the part that went out twice, by itself and once, and the organisation is told why.
 */
import { expect, it } from "vitest";

import "./harness-overage-door";
import { runDunning } from "../../../jobs/billing/dunning";
import prisma from "../../../lib/prisma";
import { readDisputePause } from "../../../lib/payments/wallet-dispute";
import { runAsRegisteredPlatform } from "../../fixtures/gst-registered";
import {
  bellsOf,
  BIG,
  CREDIT,
  credit,
  emailsOf,
  gatewayRefunds,
  issue,
  left,
  lose,
  ownerOf,
  type Paid,
  payByCard,
  raise,
  serializable,
  SMALL,
  standing,
  withCredit,
} from "./harness-invoice-credit";
import { findingsOf } from "./harness-member-charge";

runAsRegisteredPlatform();

const numberOf = async (id: string) =>
  (
    await prisma.organizationInvoice.findUniqueOrThrow({
      where: { id },
      select: { invoiceNumber: true },
    })
  ).invoiceNumber;
const events = ({ orgId }: Paid) =>
  prisma.systemEvent.count({
    where: {
      organizationId: orgId,
      message: { startsWith: "INVOICE_CREDIT_REFUNDED_TWICE" },
    },
  });

/** What the books say the organisation owes. */
const receivable = async ({ orgId }: Paid) => {
  const entries = await prisma.ledgerEntry.findMany({
    where: { account: { kind: "ORG_RECEIVABLE", organizationId: orgId } },
    select: { direction: true, amountPaise: true },
  });
  return entries.reduce(
    (sum, e) =>
      sum + Number(e.amountPaise) * (e.direction === "DEBIT" ? 1 : -1),
    0,
  );
};

it("₹11,800.00 lowered a later invoice and is then refunded: due again, billed and told once, no booking paused", async () => {
  const org = await withCredit();
  const owner = await ownerOf(org);
  const later = await issue(org, BIG);
  const [source, used] = [await numberOf(org.source), await numberOf(later)];
  const owedBefore = await receivable(org);
  const again = await gatewayRefunds(org.sourcePayment, CREDIT);
  const due = { status: "ISSUED", toPay: CREDIT };
  expect(await standing(org.source)).toMatchObject(due);
  await again();
  expect(await standing(org.source)).toMatchObject(due);
  expect((await standing(later)).toPay).toBe(BIG.total - CREDIT);
  expect(await receivable(org)).toBe(owedBefore + CREDIT);
  expect(await events(org)).toBe(1);

  expect((await bellsOf(owner)).filter((b) => b.title)).toEqual([
    expect.objectContaining({
      title: `Invoice ${source} is due again`,
      content: `By mistake, we refunded ₹11,800.00 of your payment for it after that money had already lowered invoice ${used}. So that amount is due again.`,
    }),
  ]);
  const mails = (await emailsOf(owner)).filter((m) =>
    m.subject.includes("due again"),
  );
  expect(mails).toHaveLength(1);
  expect(await readDisputePause(prisma, org.orgId)).toBeNull();
  expect(await findingsOf(org)).toEqual([]);

  // Reminders start from the first one, and paying it settles it.
  await prisma.organizationInvoice.update({
    where: { id: org.source },
    data: { dueDate: new Date(Date.now() - 86_400_000) },
  });
  await runDunning({});
  expect(
    await prisma.notificationOutbox.findMany({
      where: {
        workflowId: "org-invoice-overdue",
        entityRef: `orgInvoice:${org.source}`,
      },
      select: { payload: true },
    }),
  ).toEqual([{ payload: expect.objectContaining({ amount: "₹11,800.00" }) }]);
  await payByCard(org, org.source);
  expect(await standing(org.source)).toMatchObject({
    status: "PAID",
    toPay: 0,
  });
  expect(await findingsOf(org)).toEqual([]);
});

it("an invoice due again because its bank took the payment back still pauses new bookings", async () => {
  const org = await withCredit();
  await issue(org, BIG);
  await lose(org.sourcePayment, CREDIT);
  expect(await readDisputePause(prisma, org.orgId)).toMatchObject({
    invoiceNumbers: [await numberOf(org.source)],
  });
});

it("what its bank took was paid again, and we then refund that twice: no booking paused", async () => {
  const org = await withCredit();
  await issue(org, BIG);
  await lose(org.sourcePayment, CREDIT);
  const again = await payByCard(org, org.source);
  expect(await readDisputePause(prisma, org.orgId)).toBeNull();
  await gatewayRefunds(again, CREDIT);
  expect(await standing(org.source)).toMatchObject({
    status: "ISSUED",
    toPay: CREDIT,
  });
  expect(await readDisputePause(prisma, org.orgId)).toBeNull();
});

it("its bank took ₹5,000.00 and we then refunded the other ₹6,800.00 twice: paused while the bank's part is unpaid", async () => {
  const org = await withCredit();
  await issue(org, BIG);
  await lose(org.sourcePayment, SMALL.total);
  await gatewayRefunds(org.sourcePayment, CREDIT - SMALL.total);
  expect((await standing(org.source)).toPay).toBe(CREDIT);
  expect(await readDisputePause(prisma, org.orgId)).toMatchObject({
    invoiceNumbers: [await numberOf(org.source)],
  });
});

it("credit nothing used is only gone: nothing is billed", async () => {
  const org = await withCredit();
  await gatewayRefunds(org.sourcePayment, CREDIT);
  expect(await standing(org.source)).toMatchObject({
    status: "REFUNDED",
    toPay: 0,
  });
  expect(await left(org)).toBe(0);
  expect(await events(org)).toBe(0);
});

it("only the part a later invoice used is due again, in two refunds as in one", async () => {
  const org = await withCredit();
  await issue(org, SMALL);
  // ₹6,800.00 of it was unused, so that part went out once.
  await gatewayRefunds(org.sourcePayment, CREDIT - SMALL.total);
  expect(await standing(org.source)).toMatchObject({
    status: "PAID",
    toPay: 0,
  });
  expect(await events(org)).toBe(0);
  await gatewayRefunds(org.sourcePayment, 200_000);
  expect(await standing(org.source)).toMatchObject({
    status: "ISSUED",
    toPay: 200_000,
  });
  await gatewayRefunds(org.sourcePayment, SMALL.total - 200_000);
  expect(await standing(org.source)).toMatchObject({
    status: "ISSUED",
    toPay: SMALL.total,
  });
  expect(await events(org)).toBe(2);
});

it("other unused credit pays it at once", async () => {
  const org = await withCredit();
  const owner = await ownerOf(org);
  const later = await issue(org, BIG);
  await payByCard(org, later);
  await credit(later, 2_000_000);
  await gatewayRefunds(org.sourcePayment, CREDIT);
  expect(await standing(org.source)).toMatchObject({
    status: "PAID",
    toPay: 0,
  });
  expect(await left(org)).toBe(2_000_000 - CREDIT);
  expect((await bellsOf(owner)).map((b) => b.content)).toContainEqual(
    expect.stringMatching(
      /Your organisation’s other credit covers it, so you owe nothing\.$/,
    ),
  );
});

it("past the GST cut-off, the GST a refund's note leaves out is never asked for", async () => {
  const org = await withCredit();
  await issue(org, BIG);
  const paid = await issue(org, BIG);
  const payment = await payByCard(org, paid);
  await credit(paid, 1_000_000);
  await issue(org, SMALL);
  await prisma.organizationInvoice.update({
    where: { id: paid },
    data: { billingCycleStart: new Date("2024-04-01T00:00:00Z") },
  });
  // ₹10,000.00 of credit, of which ₹5,000.00 was used; then the whole payment goes back.
  await gatewayRefunds(payment, BIG.total);
  expect((await standing(paid)).toPay).toBe(SMALL.total);
});

it("a refund and an invoice at the same moment count the credit once", async () => {
  for (let round = 0; round < 6; round += 1) {
    const org = await withCredit();
    const [, { invoice }] = await Promise.all([
      gatewayRefunds(org.sourcePayment, CREDIT),
      serializable((tx) => raise(tx, org, BIG.before, true)),
    ]);
    const owed =
      (await standing(org.source)).toPay + (await standing(invoice.id)).toPay;
    expect(owed).toBe(BIG.total);
    expect(await left(org)).toBe(0);
  }
});
