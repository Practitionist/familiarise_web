/**
 * Razorpay sends the money of an invoice back to the card it came from. How the organisation pays today changes
 * nothing about that: its wallet gets none of it, on real Postgres.
 */
import { expect, it } from "vitest";

import prisma from "../../../lib/prisma";
import { runAsRegisteredPlatform } from "../../fixtures/gst-registered";
import {
  CREDIT,
  gatewayRefunds,
  issue,
  left,
  type Paid,
  paidInvoice,
  SMALL,
  standing,
  withCredit,
} from "./harness-invoice-credit";
import { findingsOf } from "./harness-member-charge";

runAsRegisteredPlatform();

/** The organisation moved to a wallet, still empty, after it paid the invoice. */
const toWallet = ({ orgId }: Paid) =>
  prisma.billingAccount.update({
    where: { ownerOrgId: orgId },
    data: { fundingSource: "WALLET", walletBalancePaise: 0 },
  });
const walletOf = async ({ orgId }: Paid) =>
  (
    await prisma.billingAccount.findUniqueOrThrow({
      where: { ownerOrgId: orgId },
    })
  ).walletBalancePaise;
/** The credit lines of each refund of the invoice, as `<account> <paise>`. */
const creditedOn = async (invoiceId: string) =>
  (
    await prisma.ledgerEntry.findMany({
      where: {
        direction: "CREDIT",
        transaction: { invoiceId, kind: "INVOICE_REFUND" },
      },
      select: { amountPaise: true, account: { select: { kind: true } } },
    })
  ).map(({ account, amountPaise }) => `${account.kind} ${amountPaise}`);

it("an invoice paid by card and refunded after the move to a wallet: the card gets it, the wallet nothing", async () => {
  const org = await paidInvoice();
  await toWallet(org);

  const again = await gatewayRefunds(org.sourcePayment, CREDIT);
  await again();

  expect(await walletOf(org)).toBe(0);
  expect(await creditedOn(org.source)).toEqual([`GATEWAY_CLEARING ${CREDIT}`]);
  expect((await standing(org.source)).status).toBe("REFUNDED");
  expect(await findingsOf(org)).toEqual([]);
});

it("a refund of what a later invoice had used as credit is due again once, and the wallet still gets nothing", async () => {
  const org = await withCredit();
  await issue(org, SMALL);
  await toWallet(org);

  await gatewayRefunds(org.sourcePayment, CREDIT);

  expect(await walletOf(org)).toBe(0);
  expect(await creditedOn(org.source)).toEqual([`GATEWAY_CLEARING ${CREDIT}`]);
  expect(await standing(org.source)).toMatchObject({ toPay: SMALL.total });
  expect(await left(org)).toBe(0);
});
