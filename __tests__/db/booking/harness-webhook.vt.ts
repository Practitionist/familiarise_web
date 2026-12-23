/**
 * Signed Razorpay deliveries through the real webhook route on the database tier, the stuck-event sweeper's
 * re-drive of the row the route stored, and a buyer's lapsed webinar or class hold to capture. A suite using it mocks
 * `next/server` with {@link afterCollectorMock}, so the route's after() work runs when the case says, and the
 * gateway barrel with `orderGatewayMock`.
 */
import { afterAll, beforeAll, beforeEach, expect, vi, type Mock } from "vitest";
import crypto, { randomUUID } from "node:crypto";
import { NextRequest } from "next/server";
import prisma from "../../../lib/prisma";
import { handleCheckout } from "../../../lib/payments/checkout";
import * as paymentGateway from "../../../lib/payments/index";
import { seatCheckoutInput, seedSeatBuyer, seedWebinar } from "./harness-seats";
import { refundedPaise } from "./harness-refunds.vt";
import { seedHost } from "./harness";
import { backlogQueueItems } from "./harness-backlog";
import {
  classCheckoutInput,
  seedClassUnderWay,
} from "./harness-class-series.vt";

const WEBHOOK_SECRET = "dbtier_razorpay_webhook_secret";

/** The route's after() work, in order; a callback the case never runs is a crash before dispatch. */
export const afterWork: Array<() => Promise<unknown> | unknown> = [];

export async function afterCollectorMock(): Promise<object> {
  return {
    ...(await vi.importActual<typeof import("next/server")>("next/server")),
    after: (work: () => unknown) => {
      afterWork.push(work);
    },
  };
}

/** The route verifies against this suite's own secret, never the machine's. */
export function signWebhooksWithSuiteSecret(): void {
  const prior = process.env.RAZORPAY_WEBHOOK_SECRET;
  beforeAll(() => {
    process.env.RAZORPAY_WEBHOOK_SECRET = WEBHOOK_SECRET;
  });
  beforeEach(() => {
    afterWork.length = 0;
  });
  afterAll(() => {
    if (prior === undefined) delete process.env.RAZORPAY_WEBHOOK_SECRET;
    else process.env.RAZORPAY_WEBHOOK_SECRET = prior;
  });
}

const unixSeconds = (at: Date) => Math.floor(at.getTime() / 1000);

/** A captured payment as the gateway returns it: started at `startedAt`, with no capture time of its own. */
function capturedPayment(args: {
  orderId: string;
  paymentId: string;
  amountPaise: number;
  notes: Record<string, string>;
  startedAt: Date;
}) {
  return {
    id: args.paymentId,
    entity: "payment",
    amount: args.amountPaise,
    currency: "INR",
    status: "captured",
    order_id: args.orderId,
    method: "card",
    notes: args.notes,
    created_at: unixSeconds(args.startedAt),
  };
}
export type CapturedPayment = ReturnType<typeof capturedPayment>;

/** A `payment.captured` event for `payment`, signed by the gateway at `capturedAt`. */
function capturedEvent(payment: CapturedPayment, capturedAt: Date) {
  return {
    entity: "event",
    account_id: "acc_dbtier",
    event: "payment.captured",
    contains: ["payment"],
    created_at: unixSeconds(capturedAt),
    payload: { payment: { entity: payment } },
  };
}

/** The captured payment of each order, for the doors that read the gateway. */
export const gatewayOrders = new Map<string, CapturedPayment>();

/** The Razorpay core with a client that answers from {@link gatewayOrders}. */
export async function razorpayClientMock(): Promise<object> {
  const paymentOf = (orderId: string) => {
    const payment = gatewayOrders.get(orderId);
    if (!payment) throw new Error(`no captured payment on ${orderId}`);
    return payment;
  };
  const orderOf = async (orderId: string) => ({
    id: orderId,
    status: "paid",
    amount: paymentOf(orderId).amount,
    currency: "INR",
    notes: paymentOf(orderId).notes,
  });
  return {
    ...(await vi.importActual<
      typeof import("../../../lib/payments/core/razorpay")
    >("../../../lib/payments/core/razorpay")),
    fetchRazorpayOrder: orderOf,
    // The abandoned sweep's gateway check: an order with a captured payment is live.
    cancelRazorpayOrder: async (orderId: string) =>
      gatewayOrders.has(orderId) ? "has_live_payment" : "no_live_payment",
    getRazorpayClient: () => ({
      payments: {
        fetch: async (paymentId: string) =>
          [...gatewayOrders.values()].find((p) => p.id === paymentId),
      },
      orders: {
        fetch: orderOf,
        fetchPayments: async (orderId: string) => ({
          items: [paymentOf(orderId)],
        }),
      },
    }),
    withRazorpaySdkTimeout: (_op: string, call: () => Promise<unknown>) =>
      call(),
  };
}

/** The gateway's REST answers the reconcile pass and the capture doors read, from {@link gatewayOrders}; anything else fails. */
export async function gatewayRest(url: string | URL | Request) {
  // A capture door's read of one payment: as captured, nothing refunded.
  const paymentId = /\/payments\/([^/?]+)$/.exec(String(url))?.[1];
  if (paymentId) {
    const payment = [...gatewayOrders.values()].find((p) => p.id === paymentId);
    return payment
      ? new Response(JSON.stringify(payment), { status: 200 })
      : new Response("{}", { status: 500 });
  }
  const match = /\/orders\/([^/]+)(\/payments)?$/.exec(String(url));
  const payment = match ? gatewayOrders.get(match[1]) : undefined;
  if (!match || !payment) return new Response("{}", { status: 500 });
  const body = match[2]
    ? { items: [payment] }
    : { id: match[1], status: "paid", notes: payment.notes };
  return new Response(JSON.stringify(body), { status: 200 });
}

export const GATEWAY_KEY_SECRET = "dbtier_razorpay_key_secret";

/** Razorpay keys for the suite and `fetch` answered by `answer`; both restored when the suite ends. */
export function gatewayKeysForSuite(
  answer: typeof fetch = gatewayRest as typeof fetch,
): void {
  const prior = {
    keyId: process.env.RAZORPAY_KEY_ID,
    secret: process.env.RAZORPAY_SECRET,
    fetch: global.fetch,
  };
  beforeAll(() => {
    process.env.RAZORPAY_KEY_ID = "rzp_test_dbtier";
    process.env.RAZORPAY_SECRET = GATEWAY_KEY_SECRET;
    global.fetch = answer;
  });
  afterAll(() => {
    process.env.RAZORPAY_KEY_ID = prior.keyId;
    process.env.RAZORPAY_SECRET = prior.secret;
    global.fetch = prior.fetch;
  });
}

/** The client's return for the seat's capture, signed with the suite's key, as verify-signature receives it. */
export function signedReturnRequest(seat: SeatHold): NextRequest {
  const signature = crypto
    .createHmac("sha256", GATEWAY_KEY_SECRET)
    .update(`${seat.order.paymentIntent}|${seat.paymentId}`)
    .digest("hex");
  return new NextRequest("http://localhost/api/checkout/verify-signature", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      razorpay_order_id: seat.order.paymentIntent,
      razorpay_payment_id: seat.paymentId,
      razorpay_signature: signature,
    }),
  });
}

/** The success page's poll for the seat's order, with a gateway sync. */
export const syncPollRequest = (seat: SeatHold): NextRequest =>
  new NextRequest(
    `http://localhost/api/checkout/verify?payment_intent=${seat.order.paymentIntent}&sync=true`,
  );

/** POSTs `event` to the real route, signed; `run` decides whether the route's after() dispatch runs. */
export async function deliverSigned(
  event: object,
  opts: { headerEventId?: string; run?: boolean } = {},
) {
  const { POST } = await import("../../../app/api/webhooks/razorpay/route");
  const body = JSON.stringify(event);
  const signature = crypto
    .createHmac("sha256", WEBHOOK_SECRET)
    .update(body)
    .digest("hex");
  const pending = afterWork.length;
  const res = await POST(
    new NextRequest("http://localhost/api/webhooks/razorpay", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-razorpay-signature": signature,
        "x-razorpay-event-id": opts.headerEventId ?? `evt_${randomUUID()}`,
      },
      body,
    }),
  );
  expect(res.status).toBe(200);
  if (opts.run !== false) {
    for (const work of afterWork.splice(pending)) await work();
  } else {
    afterWork.splice(pending);
  }
}

/** The stored rows of one payment's capture events. */
export const storedCaptureRows = (paymentId: string) =>
  prisma.webhookEvent.findMany({
    where: { eventId: { startsWith: `payment.captured:${paymentId}:` } },
    select: { eventId: true, isProcessed: true, error: true, payload: true },
  });

/** Ages one payment's stored capture rows past the sweeper's window and lets the real sweeper re-drive them. */
export async function redriveStored(paymentId: string) {
  const longAgo = new Date(Date.now() - 10 * 60_000);
  await prisma.webhookEvent.updateMany({
    where: { eventId: { startsWith: `payment.captured:${paymentId}:` } },
    data: {
      receivedAt: longAgo,
      claimedAt: null,
      isProcessed: false,
      processedAt: null,
      error: null,
    },
  });
  const { sweepStuckWebhookEvents } =
    await import("../../../scripts/cleanup/sweep-stuck-webhook-events");
  return sweepStuckWebhookEvents({ staleMinutes: 6 });
}

const MIN = 60_000;
export const SEAT_PRICE = 50_000;

export const gatewayId = (prefix: string) =>
  `${prefix}_${randomUUID().replaceAll("-", "").slice(0, 14)}`;

/** A signed `payment.captured` for a ₹500 payment on `orderId`, which the gateway also answers for. */
export function capturedOn(orderId: string, currency = "INR") {
  const payment = {
    ...capturedPayment({
      orderId,
      paymentId: gatewayId("pay"),
      amountPaise: SEAT_PRICE,
      notes: {},
      startedAt: new Date(Date.now() - MIN),
    }),
    currency,
  };
  gatewayOrders.set(orderId, payment);
  return { payment, event: capturedEvent(payment, new Date()) };
}

export type GatewayRefundStatus = "pending" | "processed" | "failed";
const REFUND_EVENT_OF: Record<GatewayRefundStatus, string> = {
  pending: "refund.created",
  processed: "refund.processed",
  failed: "refund.failed",
};

/** A refund of `payment` at the gateway, in the payment's own currency. */
export const gatewayRefund = (
  payment: CapturedPayment,
  amount: number,
  status: GatewayRefundStatus,
  id: string = gatewayId("rfnd"),
) => ({
  id,
  entity: "refund",
  amount,
  currency: payment.currency,
  payment_id: payment.id,
  notes: {} as Record<string, string>,
  receipt: null as string | null,
  status,
  speed_requested: "normal",
  speed_processed: status === "processed" ? "normal" : null,
  created_at: unixSeconds(new Date()),
});
export type GatewayRefund = ReturnType<typeof gatewayRefund>;

/** The event the gateway signs for `refund` at its status, with the refunded payment embedded. */
export const refundEventOf = (
  payment: CapturedPayment,
  refund: GatewayRefund,
) => ({
  entity: "event",
  account_id: "acc_dbtier",
  event: REFUND_EVENT_OF[refund.status],
  contains: ["refund", "payment"],
  created_at: unixSeconds(new Date()),
  payload: {
    refund: { entity: refund },
    payment: { entity: { ...payment, captured: true } },
  },
});

/** Every row the Backlog lists under "Captures no booking or invoice can take". */
export const unappliedQueueItems = () => backlogQueueItems("unappliedCaptures");

/** The stored rows of one gateway refund's events. */
export const storedRefundRows = (gatewayRefundId: string) =>
  prisma.webhookEvent.findMany({
    where: { eventId: { contains: `:${gatewayRefundId}:` } },
    select: { eventId: true, isProcessed: true, error: true },
  });

/** The notes the last checkout minted its gateway order with, as the gateway returns them. */
function lastCheckoutNotes() {
  const gateway = paymentGateway as unknown as {
    createPaymentIntent: Mock;
  };
  return gateway.createPaymentIntent.mock.calls.at(-1)?.[0].metadata as Record<
    string,
    string
  >;
}

/**
 * A buyer's ₹500 webinar seat bought through the real checkout, then moved in time: the webinar starts at
 * `startsAt`, the hold ended at `expiresAt` and the gateway payment started at `paymentStartedAt`.
 */
export async function webinarHold(at: {
  startsAt: Date;
  expiresAt: Date;
  paymentStartedAt: Date;
}) {
  const webinar = await seedWebinar({ capacity: 5, price: SEAT_PRICE });
  const buyer = await seedSeatBuyer();
  await handleCheckout(
    seatCheckoutInput(webinar, `capture-time-${randomUUID()}`),
    buyer.userId,
  );
  const notes = lastCheckoutNotes();
  await prisma.appointmentOccurrence.updateMany({
    where: { appointmentId: webinar.appointmentId },
    data: {
      startsAt: at.startsAt,
      endsAt: new Date(at.startsAt.getTime() + 60 * MIN),
    },
  });
  const order = await prisma.payment.findFirstOrThrow({
    where: { userId: buyer.userId, appointmentId: webinar.appointmentId },
  });
  await prisma.payment.update({
    where: { id: order.id },
    data: {
      expiresAt: at.expiresAt,
      createdAt: new Date(at.expiresAt.getTime() - 15 * MIN),
    },
  });
  return {
    webinar,
    ...atGateway(webinar.appointmentId, buyer, order, notes, at),
  };
}

/** A held seat's order, captured at the gateway: the payment started at `paymentStartedAt`. */
function atGateway(
  appointmentId: string,
  buyer: { userId: string },
  order: { id: string; paymentIntent: string; amountPaise: number },
  notes: Record<string, string>,
  at: { paymentStartedAt: Date },
) {
  const payment = capturedPayment({
    orderId: order.paymentIntent,
    paymentId: `pay_${randomUUID().replaceAll("-", "").slice(0, 14)}`,
    amountPaise: order.amountPaise,
    notes,
    startedAt: at.paymentStartedAt,
  });
  gatewayOrders.set(order.paymentIntent, payment);
  return {
    appointmentId,
    buyer,
    order,
    paymentId: payment.id,
    /** The payment's capture event, signed at `capturedAt`. */
    event: (capturedAt: Date) => capturedEvent(payment, capturedAt),
  };
}
export type SeatHold = ReturnType<typeof atGateway>;
export type WebinarHold = Awaited<ReturnType<typeof webinarHold>>;

/**
 * A buyer's seat on a verified host's two-session class at `price`, bought through the real checkout while
 * both sessions were ahead, then moved in time: session 1 starts at `startsAt` and closes enrolment, the hold
 * ran from `heldFrom` to `expiresAt`, and the gateway payment started at `paymentStartedAt`.
 */
export async function classSeatHold(at: {
  price: number;
  startsAt: Date;
  heldFrom: Date;
  expiresAt: Date;
  paymentStartedAt: Date;
}) {
  const host = await seedHost();
  await prisma.expertProfile.update({
    where: { id: host.expertProfileId },
    data: { verificationStatus: "VERIFIED" },
  });
  const cls = await seedClassUnderWay(host, {
    price: at.price,
    sessions: 2,
    delivered: 0,
  });
  const { classPlanId } = await prisma.class.findUniqueOrThrow({
    where: { id: cls.classId },
    select: { classPlanId: true },
  });
  const buyer = await seedSeatBuyer();
  await handleCheckout(
    await classCheckoutInput(
      { classPlanId, classId: cls.classId },
      `class-capture-${randomUUID()}`,
    ),
    buyer.userId,
  );
  const notes = lastCheckoutNotes();
  const [first, second] = cls.occurrenceIds;
  for (const [id, startsAt] of [
    [first, at.startsAt],
    [second, new Date(at.startsAt.getTime() + 7 * 24 * 60 * MIN)],
  ] as const) {
    await prisma.appointmentOccurrence.update({
      where: { id },
      data: { startsAt, endsAt: new Date(startsAt.getTime() + 60 * MIN) },
    });
  }
  const order = await prisma.payment.findFirstOrThrow({
    where: { userId: buyer.userId, appointmentId: cls.appointmentId },
  });
  await prisma.payment.update({
    where: { id: order.id },
    data: { expiresAt: at.expiresAt, createdAt: at.heldFrom },
  });
  await prisma.appointmentParticipant.updateMany({
    where: { appointmentId: cls.appointmentId, userId: buyer.userId },
    data: { createdAt: at.heldFrom, holdStartedAt: at.heldFrom },
  });
  return {
    cls,
    ...atGateway(cls.appointmentId, buyer, order, notes, at),
  };
}

/** The buyer's seats on the event and the money refunded on the order. */
export async function seatOutcome(hold: SeatHold) {
  const seats = await prisma.appointmentParticipant.findMany({
    where: {
      appointmentId: hold.appointmentId,
      userId: hold.buyer.userId,
    },
    select: { status: true },
  });
  return {
    seats: seats.map((s) => s.status),
    refundedPaise: await refundedPaise(hold.order.id),
  };
}

export const RELEASED = { seats: ["CANCELLED"], refundedPaise: SEAT_PRICE };
export const CONFIRMED = { seats: ["CONFIRMED"], refundedPaise: 0 };
export const UNDECIDED = { seats: ["HELD"], refundedPaise: 0 };
