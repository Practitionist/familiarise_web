/**
 * What a Razorpay event whose currency the books refuse leaves behind, driven
 * through the webhook dispatcher and read off the stored WebhookEvent: the
 * event dead-letters (it is never swept again) and no row it names moves. Only
 * a foreign refund that may still match a capture yet to be parked waits. A
 * padded or lower-case INR code is INR.
 */
import { describe, expect, it } from "vitest";
import { seedCapturedConsultation } from "./harness-discovery.vt";
import { randomUUID } from "node:crypto";
import prisma from "../../../lib/prisma";
import {
  isTerminalWebhookError,
  logWebhookEvent,
} from "../../../lib/webhooks/event-log";
import { processRazorpayWebhookEvent } from "../../../app/api/webhooks/razorpay-dispatch";

const shortId = () => randomUUID().replace(/-/g, "").slice(0, 14);

/** Stores and dispatches one event, and returns what its stored row says. */
async function deliver(event: string, payload: Record<string, unknown>) {
  const eventId = `${event}:dbtier:${randomUUID()}`;
  const { claim } = await logWebhookEvent(
    "RAZORPAY",
    eventId,
    event,
    payload as never,
  );
  await processRazorpayWebhookEvent(
    {
      entity: "event",
      account_id: "acc_dbtier",
      event,
      contains: Object.keys(payload),
      created_at: Math.floor(Date.now() / 1000),
      payload,
    },
    event,
    eventId,
    claim,
  );
  const row = await prisma.webhookEvent.findUniqueOrThrow({
    where: { eventId },
    select: { isProcessed: true, error: true, deferCount: true },
  });
  return { ...row, terminal: isTerminalWebhookError(row.error) };
}

const DEAD_LETTERED = { isProcessed: false, terminal: true, deferCount: 0 };
const WAITING = { isProcessed: false, error: null, deferCount: 1 };

const refundPayload = (over: Record<string, unknown>) => ({
  refund: {
    entity: {
      id: `rfnd_${shortId()}`,
      payment_id: `pay_${shortId()}`,
      amount: 20_000,
      currency: "USD",
      status: "processed",
      notes: {},
      ...over,
    },
  },
});

const disputePayload = (over: Record<string, unknown>) => ({
  dispute: {
    entity: {
      id: `disp_${shortId()}`,
      payment_id: `pay_${shortId()}`,
      amount: 50_000,
      amount_deducted: 0,
      currency: "USD",
      status: "open",
      reason_code: "fraud",
      respond_by: null,
      ...over,
    },
  },
});

const capturePayload = (over: Record<string, unknown>) => ({
  payment: {
    entity: {
      id: `pay_${shortId()}`,
      amount: 100_000,
      currency: "INR",
      status: "captured",
      order_id: `order_${shortId()}`,
      notes: {},
      method: "card",
      ...over,
    },
  },
});

/** A wallet-funded organisation with a ₹1,000 top-up whose order is minted and unpaid. */
async function pendingTopUp() {
  const orgId = randomUUID();
  const account = await prisma.billingAccount.create({
    data: {
      ownerOrgId: orgId,
      billingEmail: "finance@example.test",
      fundingSource: "WALLET",
      walletBalancePaise: 0,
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
  const orderId = `order_dbtier${shortId()}`;
  const topUp = await prisma.walletTopUp.create({
    data: {
      billingAccountId: account.id,
      clientIdempotencyKey: randomUUID(),
      gatewayOrderId: orderId,
      amountPaise: BigInt(100_000),
      status: "PENDING",
    },
  });
  return { orderId, topUpId: topUp.id };
}

const topUpStatus = async (id: string) =>
  (
    await prisma.walletTopUp.findUniqueOrThrow({
      where: { id },
      select: { status: true },
    })
  ).status;

describe("a dispute not in INR dead-letters", () => {
  it.each(["payment.dispute.created", "payment.dispute.lost"])(
    "%s",
    async (event) => {
      const { gatewayPaymentId } = await seedCapturedConsultation();

      expect(
        await deliver(event, disputePayload({ payment_id: gatewayPaymentId })),
      ).toMatchObject(DEAD_LETTERED);
    },
  );
});

it("a USD payout event dead-letters", async () => {
  expect(
    await deliver("payout.processed", {
      payout: {
        entity: {
          id: `pout_${shortId()}`,
          status: "processed",
          amount: 40_000,
          currency: "USD",
        },
      },
    }),
  ).toMatchObject(DEAD_LETTERED);
});

it("a USD refund of a settled INR payment dead-letters", async () => {
  const { payment, gatewayPaymentId } = await seedCapturedConsultation();

  expect(
    await deliver(
      "refund.processed",
      refundPayload({ payment_id: gatewayPaymentId }),
    ),
  ).toMatchObject(DEAD_LETTERED);
  expect(await prisma.refund.count({ where: { paymentId: payment.id } })).toBe(
    0,
  );
});

it("a USD speed change dead-letters and leaves its refund's metadata alone", async () => {
  const { payment, gatewayPaymentId } = await seedCapturedConsultation();
  const refundId = `rfnd_${shortId()}`;
  await prisma.refund.create({
    data: {
      paymentId: payment.id,
      amountPaise: BigInt(20_000),
      status: "PENDING",
      refundId,
      paymentGateway: "RAZORPAY",
      metadata: { reservationId: "r-1" },
    },
  });

  expect(
    await deliver(
      "refund.speed_changed",
      refundPayload({
        id: refundId,
        payment_id: gatewayPaymentId,
        speed_processed: "instant",
      }),
    ),
  ).toMatchObject(DEAD_LETTERED);
  expect(
    await prisma.refund.findUniqueOrThrow({
      where: { refundId },
      select: { metadata: true },
    }),
  ).toEqual({ metadata: { reservationId: "r-1" } });
});

describe("a speed change whose refund has no row", () => {
  const speedChange = (over: Record<string, unknown>) =>
    deliver(
      "refund.speed_changed",
      refundPayload({ speed_processed: "instant", ...over }),
    );

  it("of a parked capture is refused in any currency but that capture's", async () => {
    const payment_id = `pay_${shortId()}`;
    await prisma.parkedCapture.create({
      data: {
        gatewayPaymentId: payment_id,
        reason: "NOT_INR",
        currency: "USD",
        amountMinor: BigInt(20_000),
      },
    });
    for (const currency of ["EUR", "INR", " "]) {
      expect(await speedChange({ payment_id, currency })).toMatchObject(
        DEAD_LETTERED,
      );
    }
    for (const currency of ["usd", undefined]) {
      expect(await speedChange({ payment_id, currency })).toMatchObject({
        isProcessed: true,
        error: null,
      });
    }
  });

  it("of an unknown payment waits, unless its code names no currency", async () => {
    expect(await speedChange({ currency: "EUR" })).toMatchObject(WAITING);
    expect(await speedChange({ currency: " " })).toMatchObject(DEAD_LETTERED);
  });
});

describe("a USD refund whose capture may still be parked waits", () => {
  it("when no payment is recorded for it", async () => {
    expect(await deliver("refund.processed", refundPayload({}))).toMatchObject(
      WAITING,
    );
  });

  it("when its order is settled by another gateway payment, and then settles on the parked capture", async () => {
    const { payment } = await seedCapturedConsultation();
    const second = `pay_${shortId()}`;
    const refund = refundPayload({ payment_id: second });
    const event = {
      ...refund,
      payment: { entity: { id: second, order_id: payment.paymentIntent } },
    };
    expect(await deliver("refund.processed", event)).toMatchObject(WAITING);

    await prisma.parkedCapture.create({
      data: {
        gatewayPaymentId: second,
        gatewayOrderId: payment.paymentIntent,
        reason: "NOT_INR",
        currency: "USD",
        amountMinor: BigInt(20_000),
      },
    });
    expect(await deliver("refund.processed", event)).toMatchObject({
      isProcessed: true,
      error: null,
    });
    expect(
      await prisma.parkedCapture.findUniqueOrThrow({
        where: { gatewayPaymentId: second },
        select: { status: true },
      }),
    ).toEqual({ status: "REFUNDED" });
  });

  it("but not when its code is blank, which no parked capture can hold", async () => {
    expect(
      await deliver("refund.processed", refundPayload({ currency: "  " })),
    ).toMatchObject(DEAD_LETTERED);
  });
});

describe("a capture's currency code", () => {
  it.each([" inr ", "Inr"])("%j settles as INR", async (currency) => {
    const { orderId, topUpId } = await pendingTopUp();

    expect(
      await deliver(
        "payment.captured",
        capturePayload({ order_id: orderId, currency }),
      ),
    ).toMatchObject({ isProcessed: true, error: null });
    expect(await topUpStatus(topUpId)).toBe("CONFIRMED");
  });

  it.each(["", "  ", "RUPEES"])(
    "%j is refused: nothing settles and nothing is parked",
    async (currency) => {
      const { orderId, topUpId } = await pendingTopUp();
      const gatewayPaymentId = `pay_${shortId()}`;

      expect(
        await deliver(
          "payment.captured",
          capturePayload({ id: gatewayPaymentId, order_id: orderId, currency }),
        ),
      ).toMatchObject(DEAD_LETTERED);
      expect(await topUpStatus(topUpId)).toBe("PENDING");
      expect(
        await prisma.parkedCapture.count({ where: { gatewayPaymentId } }),
      ).toBe(0);
    },
  );
});
