/**
 * A refund or dispute event in any currency but INR is refused before it
 * writes an INR row: every branch of the real handlers throws, so the event
 * dead-letters and the rows it names are left as they were.
 */
import { expect, it } from "vitest";
import { seedCapturedConsultation } from "./harness-discovery.vt";
import { randomUUID } from "node:crypto";
import prisma from "../../../lib/prisma";
import {
  handleDisputeCreated,
  handleDisputeUpdated,
  handleRefundCreated,
} from "../../../app/api/webhooks/utils";

const REFUSED = /Unsupported currency code from gateway: USD/;

/** A `processed` refund event of ₹200 as the gateway would send it in USD. */
const usdRefundProcessed = (
  gatewayRefundId: string,
  orderId: string,
  gatewayPaymentId: string,
  notes: Record<string, string> = {},
) =>
  handleRefundCreated(
    gatewayRefundId,
    orderId,
    20_000,
    "USD",
    "processed",
    gatewayPaymentId,
    notes,
    true,
  );

const journalKeyed = (idempotencyKey: string) =>
  prisma.ledgerTransaction.findUnique({
    where: { idempotencyKey },
    select: { id: true },
  });

/** An active organisation with its wallet billing account. */
async function seedOrg() {
  const orgId = randomUUID();
  const account = await prisma.billingAccount.create({
    data: {
      ownerOrgId: orgId,
      billingEmail: "finance@example.test",
      fundingSource: "WALLET",
      walletBalancePaise: 150_000,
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
  return { orgId, billingAccountId: account.id };
}

it("leaves an INR refund PENDING and uncascaded when its event arrives in USD", async () => {
  const { payment, gatewayPaymentId } = await seedCapturedConsultation();
  const gatewayRefundId = `rfnd_dbtier_${randomUUID()}`;
  const refund = await prisma.refund.create({
    data: {
      paymentId: payment.id,
      amountPaise: BigInt(20_000),
      status: "PENDING",
      refundId: gatewayRefundId,
      paymentGateway: "RAZORPAY",
    },
  });

  await expect(
    usdRefundProcessed(
      gatewayRefundId,
      payment.paymentIntent,
      gatewayPaymentId,
    ),
  ).rejects.toThrow(REFUSED);

  expect(
    await prisma.refund.findUniqueOrThrow({
      where: { id: refund.id },
      select: { status: true, cascadedAt: true },
    }),
  ).toEqual({ status: "PENDING", cascadedAt: null });
});

it("leaves the app's reservation unbound when the refund naming it arrives in USD", async () => {
  const { payment, gatewayPaymentId } = await seedCapturedConsultation();
  const reservation = await prisma.refund.create({
    data: {
      paymentId: payment.id,
      amountPaise: BigInt(20_000),
      status: "PENDING",
      refundId: `pending_${randomUUID()}`,
      paymentGateway: "RAZORPAY",
    },
  });

  await expect(
    usdRefundProcessed(
      `rfnd_dbtier_${randomUUID()}`,
      payment.paymentIntent,
      gatewayPaymentId,
      { reservationId: reservation.id },
    ),
  ).rejects.toThrow(REFUSED);

  expect(
    await prisma.refund.findUniqueOrThrow({
      where: { id: reservation.id },
      select: { refundId: true, status: true, cascadedAt: true },
    }),
  ).toEqual({
    refundId: reservation.refundId,
    status: "PENDING",
    cascadedAt: null,
  });
});

it("books no top-up refund when the refund of a confirmed top-up arrives in USD", async () => {
  const { billingAccountId } = await seedOrg();
  const providerPaymentId = `pay_dbtier_${randomUUID()}`;
  await prisma.walletTopUp.create({
    data: {
      billingAccountId,
      clientIdempotencyKey: randomUUID(),
      gatewayPaymentId: providerPaymentId,
      amountPaise: BigInt(150_000),
      status: "CONFIRMED",
    },
  });
  const gatewayRefundId = `rfnd_dbtier_${randomUUID()}`;

  await expect(
    usdRefundProcessed(
      gatewayRefundId,
      `order_unknown_${randomUUID()}`,
      providerPaymentId,
    ),
  ).rejects.toThrow(REFUSED);

  expect(await journalKeyed(`topup-refund:${gatewayRefundId}`)).toBeNull();
  expect(
    await prisma.billingAccount.findUniqueOrThrow({
      where: { id: billingAccountId },
      select: { walletBalancePaise: true },
    }),
  ).toMatchObject({ walletBalancePaise: 150_000 });
});

it("books no invoice refund when the refund of an invoice payment arrives in USD", async () => {
  const { orgId, billingAccountId } = await seedOrg();
  const providerPaymentId = `pay_dbtier_${randomUUID()}`;
  await prisma.organizationInvoice.create({
    data: {
      billingAccountId,
      organizationId: orgId,
      invoiceNumber: `INV-${randomUUID().slice(0, 8)}`,
      subtotalPaise: BigInt(100_000),
      igstPaise: BigInt(18_000),
      totalPaise: BigInt(118_000),
      dueDate: new Date(Date.now() + 86_400_000),
      providerPaymentId,
    },
  });
  const gatewayRefundId = `rfnd_dbtier_${randomUUID()}`;

  await expect(
    usdRefundProcessed(
      gatewayRefundId,
      `order_unknown_${randomUUID()}`,
      providerPaymentId,
    ),
  ).rejects.toThrow(REFUSED);

  expect(await journalKeyed(`invoice-refund:${gatewayRefundId}`)).toBeNull();
});

it("fills no figure on a decided dispute when its redelivery arrives in USD", async () => {
  const { payment, gatewayPaymentId } = await seedCapturedConsultation();
  const disputeId = `disp_dbtier_${randomUUID()}`;
  const dispute = await prisma.dispute.create({
    data: {
      paymentId: payment.id,
      amountPaise: BigInt(50_000),
      reason: "fraud",
      status: "WON",
      decidedAt: new Date(),
      disputeId,
      paymentGateway: "RAZORPAY",
    },
  });

  await expect(
    handleDisputeCreated(
      disputeId,
      gatewayPaymentId,
      50_000,
      "USD",
      "fraud",
      "won",
      null,
      true,
      { isRedrive: true, amountDeductedPaise: null },
    ),
  ).rejects.toThrow(REFUSED);

  expect(
    await prisma.dispute.findUniqueOrThrow({
      where: { id: dispute.id },
      select: { deductedAmountPaise: true },
    }),
  ).toMatchObject({ deductedAmountPaise: null });
});

it("still defers a USD refund whose payment is not yet recorded, so a capture parked later can claim it", async () => {
  const result = await usdRefundProcessed(
    `rfnd_dbtier_${randomUUID()}`,
    `order_unknown_${randomUUID()}`,
    `pay_dbtier_${randomUUID()}`,
  );

  expect(result).toMatchObject({
    reason: expect.stringContaining("refund-before-capture"),
  });
});

it("leaves an INR dispute undecided when a USD verdict on it arrives", async () => {
  const { payment } = await seedCapturedConsultation();
  const disputeId = `disp_dbtier_${randomUUID()}`;
  const dispute = await prisma.dispute.create({
    data: {
      paymentId: payment.id,
      amountPaise: BigInt(50_000),
      reason: "fraud",
      status: "UNDER_REVIEW",
      disputeId,
      paymentGateway: "RAZORPAY",
    },
  });

  await expect(
    handleDisputeUpdated(
      disputeId,
      "lost",
      null,
      null,
      5_000,
      null,
      null,
      "USD",
    ),
  ).rejects.toThrow(REFUSED);

  expect(
    await prisma.dispute.findUniqueOrThrow({
      where: { id: dispute.id },
      select: { status: true, deductedAmountPaise: true },
    }),
  ).toMatchObject({ status: "UNDER_REVIEW", deductedAmountPaise: null });
});

it("refuses a USD update for a dispute it never recorded instead of waiting for one", async () => {
  await expect(
    handleDisputeUpdated(
      `disp_dbtier_${randomUUID()}`,
      "under_review",
      null,
      null,
      null,
      null,
      null,
      "USD",
    ),
  ).rejects.toThrow(REFUSED);
});

it("refuses a USD dispute of a payment it holds no row for instead of waiting for one", async () => {
  await expect(
    handleDisputeCreated(
      `disp_dbtier_${randomUUID()}`,
      `pay_dbtier_${randomUUID()}`,
      50_000,
      "USD",
      "fraud",
      "open",
      null,
      true,
      { isRedrive: true },
    ),
  ).rejects.toThrow(REFUSED);
});

it("refunds nothing from an INR parked capture when its refund arrives in USD", async () => {
  const gatewayPaymentId = `pay_dbtier_${randomUUID()}`;
  const parked = await prisma.parkedCapture.create({
    data: {
      gatewayPaymentId,
      gatewayOrderId: `order_dbtier_${randomUUID()}`,
      reason: "NO_MATCHING_ORDER",
      currency: "INR",
      amountMinor: BigInt(100_000),
    },
  });
  const gatewayRefundId = `rfnd_dbtier_${randomUUID()}`;

  await expect(
    usdRefundProcessed(
      gatewayRefundId,
      `order_unknown_${randomUUID()}`,
      gatewayPaymentId,
    ),
  ).rejects.toThrow(/USD/);

  expect(
    await prisma.parkedCaptureRefund.count({
      where: { parkedCaptureId: parked.id },
    }),
  ).toBe(0);
});

it("dead-letters a USD refund of a payment never captured and never recorded", async () => {
  const gatewayRefundId = `rfnd_dbtier_${randomUUID()}`;

  await expect(
    handleRefundCreated(
      gatewayRefundId,
      `order_unknown_${randomUUID()}`,
      20_000,
      "USD",
      "processed",
      `pay_dbtier_${randomUUID()}`,
      {},
      false,
    ),
  ).rejects.toThrow(REFUSED);

  expect(
    await prisma.systemEvent.count({
      where: { correlationId: `refund-unmatched:${gatewayRefundId}` },
    }),
  ).toBe(0);
});
