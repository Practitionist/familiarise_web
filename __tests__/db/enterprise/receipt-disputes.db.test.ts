/**
 * A bank dispute on money an organisation paid us, on Postgres. The webhook's own handlers find the receipt by its
 * captured payment id, hold a disputed top-up's money in the wallet, and settle one verdict once: the wallet pays
 * and the rest is owed, an invoice's payment is due again, a held capture's liability goes. New bookings on the
 * organisation's money wait until it has paid. What pays a loss first is in `wallet-pays-first`.
 */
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

import { readDisputesAwaitingFigure } from "../../../lib/backoffice/needs-human";
import { WalletInsufficientFundsError } from "../../../lib/api/organizations/wallet";
import { runDunning } from "../../../jobs/billing/dunning";
import { NOVU_WORKFLOWS } from "../../../lib/novu/workflows";
import { invoiceOutstandingPaise } from "../../../lib/payments/billing/org-invoice-settlement";
import { readWalletDebt } from "../../../lib/payments/ledger/wallet-debt";
import { bookTopUpRefund } from "../../../lib/payments/operations/wallet-refund";
import {
  DeferSignal,
  handleRefundCreated,
  recordDisputeDeductionTx,
} from "../../../app/api/webhooks/utils";
import {
  bellsOf,
  bookingAllowed,
  caseOf,
  creditedTopUp,
  expectWalletAgrees,
  invoiceState,
  linesOf,
  opened,
  paidInvoice,
  RUPEE,
  seedOrg,
  spend,
  topUp,
  verdict,
  walletOf,
} from "./harness-receipt-disputes";

it("holds what is left in the wallet, then takes it and records the rest as owed once", async () => {
  const org = await seedOrg("WALLET");
  const paid = await creditedTopUp(org, 50_000);
  await spend(org, 35_000);

  const { disputeId, result } = await opened(paid.gatewayPaymentId, 50_000);

  expect(result).toBeUndefined();
  expect(await caseOf(disputeId)).toMatchObject({
    status: "NEEDS_RESPONSE",
    paymentId: null,
    organizationId: org.orgId,
    heldPaise: 15_000 * RUPEE,
    owedPaise: 0,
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
    heldPaise: 0,
    owedPaise: 35_000 * RUPEE,
  });
  expect(await walletOf(org)).toBe(0);
  await expectWalletAgrees(org);
  expect((await readWalletDebt(prisma, org.orgId)).totalPaise).toBe(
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
    heldPaise: 0,
  });
  await spend(org, 500);
  expect(await walletOf(org)).toBe(500 * RUPEE);
  expect(await linesOf(`chargeback:${disputeId}`)).toBeNull();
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
    heldPaise: 1_000 * RUPEE,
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
  expect((await readWalletDebt(prisma, org.orgId)).totalPaise).toBe(0);
});

it("keeps the hold on a loss with no figure until an operator gives one", async () => {
  const org = await seedOrg("WALLET");
  const paid = await creditedTopUp(org, 1_000);
  const { disputeId } = await opened(paid.gatewayPaymentId, 1_000);
  await verdict(disputeId, "lost", null);
  expect(await caseOf(disputeId)).toMatchObject({
    status: "LOST",
    deductedAmountPaise: null,
    heldPaise: 1_000 * RUPEE,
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
  expect(await caseOf(disputeId)).toMatchObject({ heldPaise: 0 });
});

it("asks staff for a missing figure a day after the loss, because the organisation's bookings are paused", async () => {
  const org = await seedOrg("WALLET");
  const paid = await creditedTopUp(org, 1_000);
  const { disputeId } = await opened(paid.gatewayPaymentId, 1_000);
  await verdict(disputeId, "lost", null);
  const { id, decidedAt } = await prisma.dispute.findUniqueOrThrow({
    where: { disputeId },
    select: { id: true, decidedAt: true },
  });
  const listedAfter = async (hours: number) =>
    (
      await readDisputesAwaitingFigure(
        new Date(decidedAt!.getTime() + hours * 3_600_000),
      )
    ).find((item) => item.disputeRowId === id)?.message;
  expect(await listedAfter(23)).toBeUndefined();
  expect(await listedAfter(25)).toContain("none has arrived in a day");
});

it("never lets a booking and a dispute both have the last of a top-up", async () => {
  for (let round = 0; round < 6; round++) {
    const org = await seedOrg("WALLET");
    const paid = await creditedTopUp(org, 1_000);
    const [booked] = await Promise.allSettled([
      spend(org, 800),
      opened(paid.gatewayPaymentId, 1_000),
    ]);
    const [row] = await prisma.dispute.findMany({
      where: { organizationId: org.orgId },
      select: { disputeId: true },
    });
    const held = (await caseOf(row.disputeId))?.heldPaise;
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
    owedPaise: 400 * RUPEE,
  });
  await expectWalletAgrees(org);
});

it("makes a paid invoice due again, starts its reminders over, and lets a second payment settle it", async () => {
  const { org, invoice, pay, gatewayPaymentId } = await paidInvoice(20_000);
  const { disputeId } = await opened(gatewayPaymentId, 20_000);
  expect(await caseOf(disputeId)).toMatchObject({
    organizationId: org.orgId,
    heldPaise: 0,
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
  expect((await readWalletDebt(prisma, org.orgId)).totalPaise).toBe(0);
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
  expect((await caseOf(disputeId))?.heldPaise).toBe(10_000 * RUPEE);

  await spend(org, 40_000);
  await verdict(disputeId, "lost", 10_000 * RUPEE);
  expect(await linesOf(`chargeback:${disputeId}`)).toEqual({
    "DEBIT WALLET": 10_000 * RUPEE,
    "CREDIT GATEWAY_CLEARING": 10_000 * RUPEE,
  });
  expect(await walletOf(org)).toBe(0);
  expect(await bookingAllowed(org)).toBe(true);
});

it("books a refund of an earlier payment of an invoice its bank had taken partly back", async () => {
  const { invoice, pay, gatewayPaymentId } = await paidInvoice(20_000);
  const { disputeId } = await opened(gatewayPaymentId, 5_000);
  await verdict(disputeId, "lost", 5_000 * RUPEE);
  expect((await pay(5_000 * RUPEE)).kind).toBe("PAID");

  // The invoice now names the second payment; the money goes back on the first.
  const refundId = gatewayId("rfnd");
  const answer = await handleRefundCreated(
    refundId,
    gatewayId("order"),
    15_000 * RUPEE,
    "INR",
    "processed",
    gatewayPaymentId,
    {},
    true,
  );

  expect(answer).not.toBeInstanceOf(DeferSignal);
  expect(await linesOf(`invoice-refund:${refundId}`)).toMatchObject({
    "CREDIT GATEWAY_CLEARING": 15_000 * RUPEE,
  });
  expect(
    toPlain(
      await prisma.organizationInvoiceReceipt.findFirstOrThrow({
        where: { reference: gatewayPaymentId },
        select: { returnedPaise: true },
      }),
    ),
  ).toEqual({ returnedPaise: 20_000 * RUPEE });
  expect(
    await prisma.creditNote.count({ where: { invoiceId: invoice.id } }),
  ).toBe(1);
});

it("sends the first overdue notice again after every loss, the second one on the same invoice too", async () => {
  const { org, invoice, pay, gatewayPaymentId } = await paidInvoice(20_000);
  const noticed = async () => {
    await runDunning({});
    return prisma.notificationOutbox.count({
      where: {
        workflowId: NOVU_WORKFLOWS.ORG_INVOICE_OVERDUE,
        entityRef: `orgInvoice:${invoice.id}`,
      },
    });
  };
  // Two disputes about the same payment, each for a part of it: one receipt, two losses.
  const lose = async () => {
    const { disputeId } = await opened(gatewayPaymentId, 5_000);
    await verdict(disputeId, "lost", 5_000 * RUPEE);
  };
  await lose();
  const first = await noticed();
  expect(first).toBeGreaterThan(0);
  expect((await pay(5_000 * RUPEE)).kind).toBe("PAID");

  await lose();

  expect(await noticed()).toBe(2 * first);
  expect(await bookingAllowed(org)).toBe(false);
});

it.each([
  { lost: 20_000, refunded: 5_000, applied: null, twice: 5_000 },
  { lost: 18_000, refunded: 5_000, applied: 2_000, twice: 3_000 },
])(
  "records a ₹$refunded refund of a held payment that lands after the bank took ₹$lost, and books only its double part as owed by the gateway",
  async ({ lost, refunded, applied, twice }) => {
    const { pay } = await paidInvoice(20_000);
    const held = await pay();
    expect(held.kind).toBe("UNAPPLIED");
    const { disputeId } = await opened(held.gatewayPaymentId, 20_000);
    await verdict(disputeId, "lost", lost * RUPEE);
    const refundId = gatewayId("rfnd");
    const deliver = () =>
      handleRefundCreated(
        refundId,
        gatewayId("order"),
        refunded * RUPEE,
        "INR",
        "processed",
        held.gatewayPaymentId,
        {},
        true,
      );

    await deliver();
    await deliver();

    expect(await linesOf(`unapplied-refund:${refundId}`)).toEqual(
      applied && {
        "DEBIT UNAPPLIED_RECEIPTS": applied * RUPEE,
        "CREDIT GATEWAY_CLEARING": applied * RUPEE,
      },
    );
    expect(await linesOf(`gateway-receivable:${refundId}`)).toEqual({
      "DEBIT GATEWAY_RECEIVABLE": twice * RUPEE,
      "CREDIT GATEWAY_CLEARING": twice * RUPEE,
    });
    expect(
      toPlain(
        await prisma.parkedCapture.findUniqueOrThrow({
          where: { gatewayPaymentId: held.gatewayPaymentId },
          select: {
            status: true,
            refundedMinor: true,
            takenBackMinor: true,
            refunds: { select: { status: true, amountMinor: true } },
          },
        }),
      ),
    ).toEqual({
      status: "REFUNDED",
      refundedMinor: refunded * RUPEE,
      takenBackMinor: (20_000 - refunded) * RUPEE,
      refunds: [{ status: "SUCCEEDED", amountMinor: refunded * RUPEE }],
    });
  },
);
