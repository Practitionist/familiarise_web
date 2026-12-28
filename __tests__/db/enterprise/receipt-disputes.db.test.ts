/**
 * A bank dispute on money an organisation paid us, on Postgres. The webhook's own handlers find the receipt by its
 * captured payment id, hold what is unspent of a disputed top-up, and settle one verdict once: a top-up's unspent
 * part leaves the wallet and the rest is owed, an invoice's payment is due again, a held capture's liability goes.
 * New bookings on the organisation's money wait until it has paid.
 */
import { randomUUID } from "node:crypto";
import { expect, it, vi } from "vitest";
import { toPlain } from "../../../lib/data/serialize";
import prisma from "../../../lib/prisma";
import { gatewayId } from "../booking/harness-webhook";

vi.mock("next/server", async () =>
  (
    await vi.importActual<typeof import("../booking/harness-webhook")>(
      "../booking/harness-webhook",
    )
  ).afterCollectorMock(),
);
vi.mock("../../../lib/payments/core/razorpay", async () =>
  (
    await vi.importActual<typeof import("../booking/harness-webhook")>(
      "../booking/harness-webhook",
    )
  ).razorpayClientMock(),
);

import {
  confirmTopUp,
  openShortfallReceivablePaise,
  walletDebit,
  WalletInsufficientFundsError,
} from "../../../lib/api/organizations/wallet";
import {
  applyOrgInvoiceCapture,
  invoiceOutstandingPaise,
} from "../../../lib/payments/billing/org-invoice-settlement";
import { postLedgerTxn } from "../../../lib/payments/ledger/post";
import { bookTopUpRefund } from "../../../lib/payments/operations/wallet-refund";
import {
  assertNoDisputedMoneyOwed,
  heldForOpenDisputesPaise,
} from "../../../lib/payments/wallet-dispute";
import {
  DeferSignal,
  handleDisputeCreated,
  handleDisputeUpdated,
  handleRefundCreated,
  recordDisputeDeductionTx,
} from "../../../app/api/webhooks/utils";

const RUPEE = 100;
const DAY = 86_400_000;

async function seedOrg(fundingSource: "WALLET" | "INVOICE") {
  const orgId = randomUUID();
  const account = await prisma.billingAccount.create({
    data: {
      ownerOrgId: orgId,
      billingEmail: "finance@example.test",
      fundingSource,
    },
  });
  await prisma.organization.create({
    data: {
      id: orgId,
      name: `Org ${orgId.slice(0, 6)}`,
      slug: `org-${orgId}`,
      status: "ACTIVE",
      billingAccountId: account.id,
    },
  });
  const owner = await prisma.user.create({
    data: {
      name: "Owner",
      email: `owner-${orgId}@example.test`,
      emailVerified: true,
    },
  });
  await prisma.orgMembership.create({
    data: {
      organizationId: orgId,
      userId: owner.id,
      role: "OWNER",
      status: "ACTIVE",
    },
  });
  return { orgId, billingAccountId: account.id, ownerId: owner.id };
}
type Org = Awaited<ReturnType<typeof seedOrg>>;

/** A top-up the capture webhook credited. */
async function topUp(org: Org, rupees: number) {
  const key = randomUUID();
  const gatewayPaymentId = gatewayId("pay");
  const { id } = await prisma.walletTopUp.create({
    data: {
      billingAccountId: org.billingAccountId,
      amountPaise: rupees * RUPEE,
      clientIdempotencyKey: key,
      gatewayOrderId: gatewayId("order"),
    },
  });
  const confirm = () =>
    confirmTopUp(prisma, {
      clientIdempotencyKey: key,
      gatewayPaymentId,
      amountPaise: rupees * RUPEE,
    });
  return { id, key, gatewayPaymentId, confirm };
}

async function creditedTopUp(org: Org, rupees: number) {
  const made = await topUp(org, rupees);
  await made.confirm();
  return made;
}

/** A booking the wallet paid for, with its journal line. */
const spend = (org: Org, rupees: number) =>
  prisma.$transaction(async (tx) => {
    await walletDebit(tx, {
      billingAccountId: org.billingAccountId,
      amountPaise: rupees * RUPEE,
      reason: "BOOKING",
    });
    await postLedgerTxn(tx, {
      idempotencyKey: `booking:${randomUUID()}`,
      kind: "BOOKING",
      postings: [
        {
          account: { kind: "WALLET", organizationId: org.orgId },
          direction: "DEBIT",
          amountPaise: rupees * RUPEE,
        },
        {
          account: { kind: "PLATFORM_FEE" },
          direction: "CREDIT",
          amountPaise: rupees * RUPEE,
        },
      ],
    });
  });

const opened = (
  gatewayPaymentId: string,
  rupees: number,
  over: { id?: string; status?: string; deducted?: number } = {},
) => {
  const disputeId = over.id ?? gatewayId("disp");
  return handleDisputeCreated(
    disputeId,
    gatewayPaymentId,
    rupees * RUPEE,
    "INR",
    "goods_not_received",
    over.status ?? "open",
    Math.floor((Date.now() + 5 * DAY) / 1000),
    false,
    {
      phase: "chargeback",
      amountDeductedPaise: over.deducted ?? 0,
      webhookEventId: `evt_${randomUUID()}`,
    },
  ).then((result) => ({ disputeId, result }));
};

const verdict = (
  disputeId: string,
  status: "won" | "lost" | "closed" | "under_review",
  deductedPaise: number | null,
) =>
  handleDisputeUpdated(
    disputeId,
    status,
    null,
    null,
    deductedPaise,
    "chargeback",
    `evt_${randomUUID()}`,
    "INR",
  );

const caseOf = async (disputeId: string) =>
  toPlain(
    await prisma.dispute.findUnique({
      where: { disputeId },
      select: {
        status: true,
        paymentId: true,
        organizationId: true,
        walletHeldPaise: true,
        walletOwedPaise: true,
        deductedAmountPaise: true,
      },
    }),
  );

const walletOf = async (org: Org) =>
  Number(
    (
      await prisma.billingAccount.findUniqueOrThrow({
        where: { id: org.billingAccountId },
        select: { walletBalancePaise: true },
      })
    ).walletBalancePaise,
  );

/** One journal's lines as `DEBIT ACCOUNT`: paise, balanced by construction of the ledger. */
async function linesOf(idempotencyKey: string) {
  const txn = await prisma.ledgerTransaction.findUnique({
    where: { idempotencyKey },
    select: {
      entries: {
        select: {
          direction: true,
          amountPaise: true,
          account: { select: { kind: true } },
        },
      },
    },
  });
  return (
    txn &&
    Object.fromEntries(
      txn.entries.map((e) => [
        `${e.direction} ${e.account.kind}`,
        Number(e.amountPaise),
      ]),
    )
  );
}

/** The wallet cache equals the WALLET account, so no drift can freeze it. */
async function expectWalletAgrees(org: Org) {
  const entries = await prisma.ledgerEntry.findMany({
    where: { account: { kind: "WALLET", organizationId: org.orgId } },
    select: { direction: true, amountPaise: true },
  });
  const journal = entries.reduce(
    (sum, e) =>
      sum + (e.direction === "CREDIT" ? 1 : -1) * Number(e.amountPaise),
    0,
  );
  expect(await walletOf(org)).toBe(journal);
}

const bookingAllowed = async (org: Org) => {
  try {
    await assertNoDisputedMoneyOwed(prisma, org.orgId);
    return true;
  } catch (err) {
    expect(err).toMatchObject({ code: "ORG_NOT_OPERATIONAL", httpStatus: 403 });
    return false;
  }
};

const bellsOf = async (org: Org) =>
  (
    await prisma.notificationOutbox.findMany({
      where: { workflowId: "general-announcement" },
      select: { payload: true, recipients: true },
    })
  )
    .filter((b) => JSON.stringify(b.recipients).includes(org.ownerId))
    .map((b) => (b.payload as { content: string }).content);

async function paidInvoice(rupees: number) {
  const org = await seedOrg("INVOICE");
  const invoice = await prisma.organizationInvoice.create({
    data: {
      billingAccountId: org.billingAccountId,
      organizationId: org.orgId,
      invoiceNumber: `INV-${randomUUID().slice(0, 8)}`,
      status: "OVERDUE",
      issuedAt: new Date(Date.now() - 60 * DAY),
      supplierName: "Familiarise",
      supplierGstin: "29AAAAA0000A1Z5",
      supplierAddress: "1 Platform Road",
      supplierStateCode: "29",
      buyerLegalName: "Org Private Limited",
      buyerAddressLine1: "1 Test Road",
      buyerCity: "Bengaluru",
      buyerPostalCode: "560001",
      buyerCountryCode: "IN",
      buyerStateCode: "29",
      placeOfSupply: "29",
      markedOverdueAt: new Date(Date.now() - 20 * DAY),
      dunningReminderCount: 2,
      lastDunningReminderAt: new Date(Date.now() - 10 * DAY),
      subtotalPaise: rupees * RUPEE,
      totalPaise: rupees * RUPEE,
      dueDate: new Date(Date.now() - 30 * DAY),
    },
    select: { id: true, invoiceNumber: true },
  });
  const pay = async (paise = rupees * RUPEE) => {
    const gatewayPaymentId = gatewayId("pay");
    const outcome = await prisma.$transaction((tx) =>
      applyOrgInvoiceCapture(tx, {
        invoiceId: invoice.id,
        gatewayPaymentId,
        gatewayOrderId: gatewayId("order"),
        capturedPaise: paise,
        captureTime: { kind: "signed_event", at: new Date() },
        notesOrganizationId: org.orgId,
      }),
    );
    return { gatewayPaymentId, kind: outcome.kind };
  };
  const first = await pay();
  expect(first.kind).toBe("PAID");
  return { org, invoice, pay, gatewayPaymentId: first.gatewayPaymentId };
}

const invoiceState = async (id: string) =>
  toPlain(
    await prisma.organizationInvoice.findUniqueOrThrow({
      where: { id },
      select: {
        status: true,
        paidAt: true,
        markedOverdueAt: true,
        dunningReminderCount: true,
      },
    }),
  );

it("holds what is unspent of a disputed top-up, then takes it and records the rest as owed once", async () => {
  const org = await seedOrg("WALLET");
  const paid = await creditedTopUp(org, 50_000);
  await spend(org, 35_000);

  const { disputeId, result } = await opened(paid.gatewayPaymentId, 50_000);

  expect(result).toBeUndefined();
  expect(await caseOf(disputeId)).toMatchObject({
    status: "NEEDS_RESPONSE",
    paymentId: null,
    organizationId: org.orgId,
    walletHeldPaise: 15_000 * RUPEE,
    walletOwedPaise: 0,
  });
  // The held money buys nothing, and nothing is owed yet, so a booking is refused for the balance alone.
  await expect(spend(org, 1)).rejects.toBeInstanceOf(
    WalletInsufficientFundsError,
  );
  expect(await walletOf(org)).toBe(15_000 * RUPEE);
  expect(await bookingAllowed(org)).toBe(true);

  await verdict(disputeId, "lost", 50_000 * RUPEE);
  await verdict(disputeId, "lost", 50_000 * RUPEE);

  expect(await linesOf(`chargeback:${disputeId}`)).toEqual({
    "DEBIT WALLET": 15_000 * RUPEE,
    "DEBIT ORG_RECEIVABLE": 35_000 * RUPEE,
    "CREDIT GATEWAY_CLEARING": 50_000 * RUPEE,
  });
  expect(await caseOf(disputeId)).toMatchObject({
    status: "LOST",
    walletHeldPaise: 0,
    walletOwedPaise: 35_000 * RUPEE,
  });
  expect(await walletOf(org)).toBe(0);
  await expectWalletAgrees(org);
  expect(await openShortfallReceivablePaise(prisma, org.orgId)).toBe(
    35_000 * RUPEE,
  );
  expect(await bookingAllowed(org)).toBe(false);
  expect((await bellsOf(org)).join("\n")).toContain(
    "₹15,000.00 came out of your wallet and your organisation owes ₹35,000.00.",
  );

  // A part payment keeps the pause; the rest lifts it and only the surplus reaches the wallet.
  await creditedTopUp(org, 20_000);
  expect(await bookingAllowed(org)).toBe(false);
  await creditedTopUp(org, 20_000);
  expect(await bookingAllowed(org)).toBe(true);
  expect(await walletOf(org)).toBe(5_000 * RUPEE);
  await expectWalletAgrees(org);
});

it("gives the hold back when the bank decides for us", async () => {
  const org = await seedOrg("WALLET");
  const paid = await creditedTopUp(org, 1_000);
  const { disputeId } = await opened(paid.gatewayPaymentId, 1_000);
  await expect(spend(org, 500)).rejects.toThrow();

  await verdict(disputeId, "won", 0);

  expect(await caseOf(disputeId)).toMatchObject({
    status: "WON",
    walletHeldPaise: 0,
  });
  await spend(org, 500);
  expect(await walletOf(org)).toBe(500 * RUPEE);
  expect(await linesOf(`chargeback:${disputeId}`)).toBeNull();
});

it("leaves money added later alone: only the disputed top-up's own unspent part is held", async () => {
  const org = await seedOrg("WALLET");
  const first = await creditedTopUp(org, 1_000);
  await spend(org, 700);
  await creditedTopUp(org, 2_000);

  const { disputeId } = await opened(first.gatewayPaymentId, 1_000);

  expect(await caseOf(disputeId)).toMatchObject({
    walletHeldPaise: 300 * RUPEE,
  });
  await spend(org, 2_000);
  await expect(spend(org, 1)).rejects.toThrow();
});

it("waits for a capture that arrives after its dispute", async () => {
  const org = await seedOrg("WALLET");
  const paid = await topUp(org, 1_000);
  const early = await opened(paid.gatewayPaymentId, 1_000);
  expect(early.result).toBeInstanceOf(DeferSignal);
  expect(await caseOf(early.disputeId)).toBeNull();

  await paid.confirm();
  await opened(paid.gatewayPaymentId, 1_000, { id: early.disputeId });

  expect(await caseOf(early.disputeId)).toMatchObject({
    status: "NEEDS_RESPONSE",
    walletHeldPaise: 1_000 * RUPEE,
  });
});

it("books a partial loss, and a second dispute only on what is left", async () => {
  const org = await seedOrg("WALLET");
  const paid = await creditedTopUp(org, 1_000);
  const first = await opened(paid.gatewayPaymentId, 1_000);
  await verdict(first.disputeId, "lost", 600 * RUPEE);
  expect(await walletOf(org)).toBe(400 * RUPEE);

  const second = await opened(paid.gatewayPaymentId, 1_000, {
    status: "lost",
    deducted: 1_000 * RUPEE,
  });

  // ₹400 was left of the top-up; the other ₹600 was taken twice and Razorpay owes it back.
  expect(await linesOf(`chargeback:${second.disputeId}`)).toEqual({
    "DEBIT WALLET": 400 * RUPEE,
    "CREDIT GATEWAY_CLEARING": 400 * RUPEE,
  });
  const row = await prisma.dispute.findUniqueOrThrow({
    where: { disputeId: second.disputeId },
    select: { id: true },
  });
  expect(await linesOf(`gateway-receivable:${row.id}`)).toEqual({
    "DEBIT GATEWAY_RECEIVABLE": 600 * RUPEE,
    "CREDIT GATEWAY_CLEARING": 600 * RUPEE,
  });
  expect(await bookingAllowed(org)).toBe(true);
  await expectWalletAgrees(org);
});

it("books a refund that lands after the bank took the top-up back as owed by the gateway, once", async () => {
  const org = await seedOrg("WALLET");
  const paid = await creditedTopUp(org, 1_000);
  await opened(paid.gatewayPaymentId, 1_000, {
    status: "lost",
    deducted: 1_000 * RUPEE,
  });
  const refundId = gatewayId("rfnd");
  const refund = () =>
    prisma.$transaction((tx) =>
      bookTopUpRefund(tx, {
        topUp: {
          billingAccountId: org.billingAccountId,
          amountPaise: 1_000 * RUPEE,
          clientIdempotencyKey: paid.key,
        },
        refundId,
        amountPaise: 1_000 * RUPEE,
      }),
    );
  await refund();
  await refund();
  expect(await linesOf(`topup-refund:${refundId}`)).toBeNull();
  expect(await linesOf(`gateway-receivable:${refundId}`)).toEqual({
    "DEBIT GATEWAY_RECEIVABLE": 1_000 * RUPEE,
    "CREDIT GATEWAY_CLEARING": 1_000 * RUPEE,
  });
  expect(await openShortfallReceivablePaise(prisma, org.orgId)).toBe(0);
});

it("keeps the hold on a loss with no figure until an operator gives one", async () => {
  const org = await seedOrg("WALLET");
  const paid = await creditedTopUp(org, 1_000);
  const { disputeId } = await opened(paid.gatewayPaymentId, 1_000);
  await verdict(disputeId, "lost", null);
  expect(await caseOf(disputeId)).toMatchObject({
    status: "LOST",
    deductedAmountPaise: null,
    walletHeldPaise: 1_000 * RUPEE,
  });
  const { id } = await prisma.dispute.findUniqueOrThrow({
    where: { disputeId },
    select: { id: true },
  });
  await prisma.$transaction((tx) =>
    recordDisputeDeductionTx(tx, id, 250 * RUPEE),
  );
  expect(await linesOf(`chargeback:${disputeId}`)).toEqual({
    "DEBIT WALLET": 250 * RUPEE,
    "CREDIT GATEWAY_CLEARING": 250 * RUPEE,
  });
  expect(await caseOf(disputeId)).toMatchObject({ walletHeldPaise: 0 });
});

it("never lets a booking and a dispute both have the last of a top-up", async () => {
  for (let round = 0; round < 6; round++) {
    const org = await seedOrg("WALLET");
    const paid = await creditedTopUp(org, 1_000);
    const [booked] = await Promise.allSettled([
      spend(org, 800),
      opened(paid.gatewayPaymentId, 1_000),
    ]);
    const held = await heldForOpenDisputesPaise(prisma, org.orgId);
    const balance = await walletOf(org);
    expect(balance).toBe(
      booked.status === "fulfilled" ? 200 * RUPEE : 1_000 * RUPEE,
    );
    expect(held).toBe(balance);
    await expectWalletAgrees(org);
  }
});

it("settles a verdict delivered twice at once only once", async () => {
  const org = await seedOrg("WALLET");
  const paid = await creditedTopUp(org, 1_000);
  await spend(org, 400);
  const { disputeId } = await opened(paid.gatewayPaymentId, 1_000);
  await Promise.all([
    verdict(disputeId, "lost", 1_000 * RUPEE),
    verdict(disputeId, "lost", 1_000 * RUPEE),
  ]);
  expect(await walletOf(org)).toBe(0);
  expect(await caseOf(disputeId)).toMatchObject({
    walletOwedPaise: 400 * RUPEE,
  });
  await expectWalletAgrees(org);
});

it("makes a paid invoice due again, starts its reminders over, and lets a second payment settle it", async () => {
  const { org, invoice, pay, gatewayPaymentId } = await paidInvoice(20_000);
  const { disputeId } = await opened(gatewayPaymentId, 20_000);
  expect(await caseOf(disputeId)).toMatchObject({
    organizationId: org.orgId,
    walletHeldPaise: 0,
  });
  expect(await invoiceState(invoice.id)).toMatchObject({ status: "PAID" });
  expect(await bookingAllowed(org)).toBe(true);

  await verdict(disputeId, "lost", 20_000 * RUPEE);

  expect(await linesOf(`invoice-chargeback:${disputeId}`)).toEqual({
    "DEBIT ORG_RECEIVABLE": 20_000 * RUPEE,
    "CREDIT GATEWAY_CLEARING": 20_000 * RUPEE,
  });
  expect(await invoiceState(invoice.id)).toEqual({
    status: "ISSUED",
    paidAt: null,
    markedOverdueAt: null,
    dunningReminderCount: 0,
  });
  expect(await invoiceOutstandingPaise(prisma, invoice.id)).toBe(
    20_000 * RUPEE,
  );
  // An invoice debt is never paid by a wallet top-up.
  expect(await openShortfallReceivablePaise(prisma, org.orgId)).toBe(0);
  expect(await bookingAllowed(org)).toBe(false);
  // No credit note: the invoice stands.
  expect(
    await prisma.creditNote.count({ where: { invoiceId: invoice.id } }),
  ).toBe(0);

  const again = await pay();
  expect(again.kind).toBe("PAID");
  expect(
    await linesOf(`invoicepaid:${invoice.id}:${again.gatewayPaymentId}`),
  ).toEqual({
    "DEBIT GATEWAY_CLEARING": 20_000 * RUPEE,
    "CREDIT ORG_RECEIVABLE": 20_000 * RUPEE,
  });
  expect(await invoiceState(invoice.id)).toMatchObject({ status: "PAID" });
  expect(await bookingAllowed(org)).toBe(true);
});

it("asks again only for the part of an invoice the bank took", async () => {
  const { invoice, gatewayPaymentId } = await paidInvoice(20_000);
  const { disputeId } = await opened(gatewayPaymentId, 5_000);
  await verdict(disputeId, "lost", 5_000 * RUPEE);
  expect(await invoiceOutstandingPaise(prisma, invoice.id)).toBe(5_000 * RUPEE);
});

it("counts an earlier refund of the invoice payment before the loss", async () => {
  const { invoice, gatewayPaymentId } = await paidInvoice(20_000);
  await handleRefundCreated(
    gatewayId("rfnd"),
    gatewayId("order"),
    5_000 * RUPEE,
    "INR",
    "processed",
    gatewayPaymentId,
    {},
    true,
  );
  const { disputeId } = await opened(gatewayPaymentId, 20_000);
  await verdict(disputeId, "lost", 20_000 * RUPEE);
  // ₹15,000 was left with us; ₹5,000 went back twice.
  expect(await linesOf(`invoice-chargeback:${disputeId}`)).toMatchObject({
    "DEBIT ORG_RECEIVABLE": 15_000 * RUPEE,
  });
  expect(await invoiceOutstandingPaise(prisma, invoice.id)).toBe(
    15_000 * RUPEE,
  );
});

it("tells the two captures of one invoice apart: the held one's loss never reopens the invoice", async () => {
  const { invoice, pay } = await paidInvoice(20_000);
  const second = await pay();
  expect(second.kind).toBe("UNAPPLIED");
  const { disputeId } = await opened(second.gatewayPaymentId, 20_000);
  await verdict(disputeId, "lost", 20_000 * RUPEE);

  expect(await linesOf(`unapplied-chargeback:${disputeId}`)).toEqual({
    "DEBIT UNAPPLIED_RECEIPTS": 20_000 * RUPEE,
    "CREDIT GATEWAY_CLEARING": 20_000 * RUPEE,
  });
  expect(await invoiceState(invoice.id)).toMatchObject({ status: "PAID" });
  expect(
    toPlain(
      await prisma.parkedCapture.findUniqueOrThrow({
        where: { gatewayPaymentId: second.gatewayPaymentId },
        select: { status: true, takenBackMinor: true, refundedMinor: true },
      }),
    ),
  ).toEqual({
    status: "REFUNDED",
    takenBackMinor: 20_000 * RUPEE,
    refundedMinor: 0,
  });
});

it("a dispute about part of a top-up holds and takes only that part", async () => {
  const org = await seedOrg("WALLET");
  const added = await creditedTopUp(org, 50_000);
  const { disputeId } = await opened(added.gatewayPaymentId, 10_000);
  expect((await caseOf(disputeId))?.walletHeldPaise).toBe(10_000 * RUPEE);

  await spend(org, 40_000);
  await verdict(disputeId, "lost", 10_000 * RUPEE);
  expect(await linesOf(`chargeback:${disputeId}`)).toEqual({
    "DEBIT WALLET": 10_000 * RUPEE,
    "CREDIT GATEWAY_CLEARING": 10_000 * RUPEE,
  });
  expect(await walletOf(org)).toBe(0);
  expect(await bookingAllowed(org)).toBe(true);
});
