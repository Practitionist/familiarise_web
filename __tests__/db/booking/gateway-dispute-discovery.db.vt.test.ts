/**
 * Dispute discovery against real rows: a gateway dispute the database holds no
 * row for is imported by the dispute webhook's own handlers, so discovery and
 * the webhook end as one row and one hold whichever comes first. The gateway
 * list is mocked.
 */
import { beforeEach, expect, it } from "vitest";
import {
  CONSULTATION_PRICE_PAISE as PRICE_PAISE,
  never,
  seedCapturedConsultation,
} from "./harness-discovery.vt";
import { randomUUID } from "node:crypto";
import prisma from "../../../lib/prisma";
import { HOUR_MS } from "./harness";
import { gatewayReads } from "./harness-edges.vt";
import { handleDisputeCreated } from "../../../app/api/webhooks/utils";
import { discoverGatewayDisputes } from "../../../lib/payments/discovery/dispute-discovery";
import {
  createEarningsFromPayment,
  resolvePaymentForEarnings,
} from "../../../lib/payments/payouts";

/** A paid consultation with one unpaid earning for a dispute to hold. */
async function paidConsultation() {
  const { host, payment, gatewayPaymentId } = await seedCapturedConsultation();
  const earning = await prisma.expertEarnings.create({
    data: {
      expertProfileId: host.expertProfileId,
      paymentId: payment.id,
      grossAmountPaise: BigInt(PRICE_PAISE),
      platformFeePaise: BigInt(10_000),
      expertSharePaise: BigInt(40_000),
      status: "PENDING",
      holdUntilAt: new Date(Date.now() + 7 * 24 * HOUR_MS),
    },
  });
  return { payment, gatewayPaymentId, earningId: earning.id };
}

/** A paid consultation whose earning and `booking:<paymentId>` journal the production earnings path wrote. */
async function bookedConsultation() {
  const { payment, gatewayPaymentId } = await seedCapturedConsultation();
  const resolved = await resolvePaymentForEarnings(
    { id: payment.id },
    "CONSULTATION",
  );
  if (!resolved) throw new Error("the seeded payment resolves no earnings");
  const earningId = await createEarningsFromPayment({
    payment: resolved.paymentForEarnings,
    appointmentType: resolved.earningsAppointmentType,
    teamAt: payment.createdAt,
  });
  if (!earningId) throw new Error("the seeded payment accrued no earning");
  return { payment, gatewayPaymentId, earningId };
}

const journalsKeyed = (idempotencyKey: string) =>
  prisma.ledgerTransaction.count({ where: { idempotencyKey } });

const listedDispute = (
  id: string,
  gatewayPaymentId: string,
  over: Record<string, unknown> = {},
) => ({
  id,
  payment_id: gatewayPaymentId,
  amount: PRICE_PAISE,
  currency: "INR",
  status: "open",
  phase: "chargeback",
  reason_code: "goods_not_received",
  respond_by: Math.floor(Date.now() / 1000) + 5 * 24 * 3600,
  amount_deducted: 0,
  ...over,
});

const disputesOf = (paymentId: string) =>
  prisma.dispute.findMany({
    where: { paymentId },
    select: { id: true, disputeId: true, status: true },
  });

const openHoldsOf = (disputeRowId: string) =>
  prisma.earningsHold.count({
    where: { reason: "DISPUTE", sourceRef: disputeRowId, releasedAt: null },
  });

const holdsEverOf = (disputeRowId: string) =>
  prisma.earningsHold.count({
    where: { reason: "DISPUTE", sourceRef: disputeRowId },
  });

const earningStatus = async (id: string) =>
  (
    await prisma.expertEarnings.findUniqueOrThrow({
      where: { id },
      select: { status: true },
    })
  ).status;

const reversalOf = (id: string) =>
  prisma.expertEarnings.findUniqueOrThrow({
    where: { id },
    select: { status: true, refundedSharePaise: true },
  });

/** The `payment.dispute.created` delivery for the same dispute. */
const deliverCreated = (disputeId: string, gatewayPaymentId: string) =>
  handleDisputeCreated(
    disputeId,
    gatewayPaymentId,
    PRICE_PAISE,
    "INR",
    "goods_not_received",
    "open",
    Math.floor(Date.now() / 1000) + 5 * 24 * 3600,
    false,
    { phase: "chargeback", webhookEventId: `evt_dbtier_${randomUUID()}` },
  );

beforeEach(() => {
  gatewayReads.listDisputes.mockReset();
  gatewayReads.fetchPayment.mockReset();
});

it("imports a dispute its webhook never delivered with one hold, and the webhook arriving afterwards adds nothing", async () => {
  const { payment, gatewayPaymentId, earningId } = await paidConsultation();
  const disputeId = `disp_dbtier_${randomUUID()}`;
  gatewayReads.listDisputes.mockResolvedValue([
    listedDispute(disputeId, gatewayPaymentId),
  ]);

  const first = await discoverGatewayDisputes(never);

  expect(first).toMatchObject({ listed: 1, imported: 1, errors: [] });
  const imported = await disputesOf(payment.id);
  expect(imported).toHaveLength(1);
  expect(imported[0]).toMatchObject({ disputeId, status: "NEEDS_RESPONSE" });
  expect(await earningStatus(earningId)).toBe("HELD");
  expect(await openHoldsOf(imported[0].id)).toBe(1);

  await deliverCreated(disputeId, gatewayPaymentId);
  const second = await discoverGatewayDisputes(never);

  expect(second).toMatchObject({ listed: 1, alreadyKnown: 1, imported: 0 });
  const after = await disputesOf(payment.id);
  expect(after).toHaveLength(1);
  expect(after[0]).toMatchObject({
    id: imported[0].id,
    status: "NEEDS_RESPONSE",
  });
  expect(await openHoldsOf(imported[0].id)).toBe(1);
});

it("leaves the row a webhook already wrote as the only row and the only hold when the list shows that dispute later", async () => {
  const { payment, gatewayPaymentId, earningId } = await paidConsultation();
  const disputeId = `disp_dbtier_${randomUUID()}`;
  await deliverCreated(disputeId, gatewayPaymentId);
  const [fromWebhook] = await disputesOf(payment.id);
  gatewayReads.listDisputes.mockResolvedValue([
    listedDispute(disputeId, gatewayPaymentId),
  ]);

  const run = await discoverGatewayDisputes(never);

  expect(run).toMatchObject({ listed: 1, alreadyKnown: 1, imported: 0 });
  const rows = await disputesOf(payment.id);
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({
    id: fromWebhook.id,
    status: "NEEDS_RESPONSE",
  });
  expect(await earningStatus(earningId)).toBe("HELD");
  expect(await openHoldsOf(fromWebhook.id)).toBe(1);
});

it("records a dispute first listed as won in one step: the row is WON and no hold was ever placed", async () => {
  const { payment, gatewayPaymentId, earningId } = await paidConsultation();
  const disputeId = `disp_dbtier_${randomUUID()}`;
  gatewayReads.listDisputes.mockResolvedValue([
    listedDispute(disputeId, gatewayPaymentId, { status: "won" }),
  ]);

  const run = await discoverGatewayDisputes(never);

  expect(run).toMatchObject({ imported: 1, errors: [] });
  const rows = await disputesOf(payment.id);
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({ disputeId, status: "WON" });
  expect(await holdsEverOf(rows[0].id)).toBe(0);
  expect(await earningStatus(earningId)).toBe("PENDING");
});

it("records a dispute first listed as lost in one step: the share and the booking journal are reversed once, its hold is released, and a replay changes nothing", async () => {
  const { payment, gatewayPaymentId, earningId } = await bookedConsultation();
  expect(await journalsKeyed(`booking:${payment.id}`)).toBe(1);
  const disputeId = `disp_dbtier_${randomUUID()}`;
  const lost = listedDispute(disputeId, gatewayPaymentId, {
    status: "lost",
    amount_deducted: PRICE_PAISE,
  });
  gatewayReads.listDisputes.mockResolvedValue([lost]);

  const first = await discoverGatewayDisputes(never);

  expect(first).toMatchObject({ imported: 1, errors: [] });
  const rows = await disputesOf(payment.id);
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({ disputeId, status: "LOST" });
  expect(await holdsEverOf(rows[0].id)).toBe(1);
  expect(await openHoldsOf(rows[0].id)).toBe(0);
  const reversed = await reversalOf(earningId);
  expect(reversed.status).toBe("REFUNDED");
  expect(await journalsKeyed(`chargeback:${disputeId}`)).toBe(1);

  const second = await discoverGatewayDisputes(never);

  expect(second).toMatchObject({ alreadyKnown: 1, imported: 0, errors: [] });
  expect(await disputesOf(payment.id)).toHaveLength(1);
  expect(await holdsEverOf(rows[0].id)).toBe(1);
  expect(await journalsKeyed(`chargeback:${disputeId}`)).toBe(1);
  // The expected side is a plain literal: a row Prisma returned never matches another by structure.
  expect(await reversalOf(earningId)).toMatchObject({
    status: "REFUNDED",
    refundedSharePaise: reversed.refundedSharePaise,
  });
});

it("defers a dispute first listed as lost while its payment has no booking journal: no row, no hold, and the earning untouched", async () => {
  const { payment, gatewayPaymentId, earningId } = await paidConsultation();
  const disputeId = `disp_dbtier_${randomUUID()}`;
  gatewayReads.listDisputes.mockResolvedValue([
    listedDispute(disputeId, gatewayPaymentId, {
      status: "lost",
      amount_deducted: PRICE_PAISE,
    }),
  ]);

  const run = await discoverGatewayDisputes(never);

  expect(run).toMatchObject({ unknownPayment: 1, imported: 0, errors: [] });
  expect(await disputesOf(payment.id)).toHaveLength(0);
  expect(
    await prisma.earningsHold.count({
      where: { expertEarningsId: earningId },
    }),
  ).toBe(0);
  expect(await earningStatus(earningId)).toBe("PENDING");
  expect(await journalsKeyed(`chargeback:${disputeId}`)).toBe(0);
});

it("keeps a won dispute WON when the list shows it open in a later phase, and records that once across two runs", async () => {
  const { payment, gatewayPaymentId } = await paidConsultation();
  const disputeId = `disp_dbtier_${randomUUID()}`;
  await prisma.dispute.create({
    data: {
      paymentId: payment.id,
      amountPaise: BigInt(PRICE_PAISE),
      reason: "database tier",
      status: "WON",
      disputeId,
      paymentGateway: "RAZORPAY",
    },
  });
  gatewayReads.listDisputes.mockResolvedValue([
    listedDispute(disputeId, gatewayPaymentId, { phase: "pre_arbitration" }),
  ]);

  const first = await discoverGatewayDisputes(never);
  await discoverGatewayDisputes(never);

  expect(first).toMatchObject({ notAdopted: 1, updated: 0, errors: [] });
  const rows = await disputesOf(payment.id);
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({ disputeId, status: "WON" });
  const recorded = await prisma.systemEvent.findMany({
    where: {
      category: "razorpay_webhook",
      correlationId: `dispute-discovery:${disputeId}:open:pre_arbitration`,
    },
    select: { severity: true },
  });
  expect(recorded).toHaveLength(1);
  expect(recorded[0]).toMatchObject({ severity: "ERROR" });
});

it("writes no dispute and no unlinked alert for a dispute whose payment the database does not know", async () => {
  const gatewayPaymentId = `pay_dbtier_${randomUUID()}`;
  const disputeId = `disp_dbtier_${randomUUID()}`;
  gatewayReads.listDisputes.mockResolvedValue([
    listedDispute(disputeId, gatewayPaymentId),
  ]);
  gatewayReads.fetchPayment.mockResolvedValue({
    id: gatewayPaymentId,
    order_id: `order_dbtier_${randomUUID()}`,
  });

  const run = await discoverGatewayDisputes(never);

  expect(run).toMatchObject({ unknownPayment: 1, imported: 0, errors: [] });
  expect(await prisma.dispute.count({ where: { disputeId } })).toBe(0);
  expect(
    await prisma.systemEvent.count({
      where: {
        category: "razorpay_webhook",
        message: { contains: disputeId },
      },
    }),
  ).toBe(0);
});
