/**
 * A stand-in for Razorpay on this machine: orders, payments, signed webhooks and refunds, kept in
 * memory. `razorpay-to-stand-in.mjs` sends the app's gateway calls here.
 */
import { createHmac, randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { text } from "node:stream/consumers";

import { z } from "zod";

import {
  APP_URL,
  assertLocalTargets,
  RAZORPAY_PORT,
  RAZORPAY_WEBHOOK_SECRET,
} from "./local-env";

const notesSchema = z.record(z.string(), z.unknown()).default({});
const orderRequestSchema = z.object({
  amount: z.number().int().positive(),
  currency: z.literal("INR"),
  notes: notesSchema,
});
const refundRequestSchema = z.object({
  amount: z.number().int().positive(),
  notes: notesSchema,
});

const newOrder = (request: z.infer<typeof orderRequestSchema>) => ({
  ...request,
  id: gatewayId("order"),
  entity: "order",
  status: "created",
  created_at: now(),
});
const newPayment = (order: Order) => ({
  id: gatewayId("pay"),
  entity: "payment",
  order_id: order.id,
  amount: order.amount,
  amount_refunded: 0,
  currency: order.currency,
  notes: order.notes,
  status: "captured",
  method: "upi",
  created_at: now(),
});
const newRefund = (
  payment: Payment,
  request: z.infer<typeof refundRequestSchema>,
) => ({
  ...request,
  id: gatewayId("rfnd"),
  entity: "refund",
  payment_id: payment.id,
  currency: payment.currency,
  status: "processed",
  created_at: now(),
});
type Order = ReturnType<typeof newOrder>;
type Payment = ReturnType<typeof newPayment>;
type Refund = ReturnType<typeof newRefund>;

const orders = new Map<string, Order>();
const payments = new Map<string, Payment>();
/** By idempotency key, so a repeated request answers the refund it already made. */
const refunds = new Map<string, Refund>();

const now = () => Math.floor(Date.now() / 1000);
const gatewayId = (kind: string) =>
  `${kind}_${randomUUID().replaceAll("-", "").slice(0, 14)}`;
const collection = (items: unknown[]) => ({
  entity: "collection",
  count: items.length,
  items,
});
const refundsOf = (paymentId: string) =>
  [...refunds.values()].filter((refund) => refund.payment_id === paymentId);

/** Answers a request the gateway would refuse. */
class Refused extends Error {
  constructor(
    message: string,
    readonly status = 400,
  ) {
    super(message);
  }
}

function known<T>(rows: Map<string, T>, id: string): T {
  const row = rows.get(id);
  if (!row) throw new Refused("The id provided does not exist");
  return row;
}

function refund(paymentId: string, key: string, body: unknown): Refund {
  const payment = known(payments, paymentId);
  const request = refundRequestSchema.parse(body);
  const repeated = refunds.get(key);
  if (repeated) {
    if (
      repeated.payment_id !== payment.id ||
      repeated.amount !== request.amount
    ) {
      throw new Refused("The key was used for a different request", 409);
    }
    return repeated;
  }
  if (payment.amount_refunded + request.amount > payment.amount) {
    throw new Refused("The refund amount exceeds the amount captured");
  }
  payment.amount_refunded += request.amount;
  const made = newRefund(payment, request);
  refunds.set(key, made);
  return made;
}

/** The buyer pays the open order, and the gateway tells the app with a signed event. */
async function pay(orderId: string): Promise<Payment> {
  const order = known(orders, orderId);
  if (order.status === "paid") throw new Refused("The order is already paid");
  const payment = newPayment(order);
  payments.set(payment.id, payment);
  order.status = "paid";
  const body = JSON.stringify({
    entity: "event",
    account_id: "acc_e2elocal",
    event: "payment.captured",
    contains: ["payment"],
    payload: { payment: { entity: payment } },
    created_at: now(),
  });
  const answer = await fetch(`${APP_URL}/api/webhooks/razorpay`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-razorpay-event-id": gatewayId("evt"),
      "x-razorpay-signature": createHmac("sha256", RAZORPAY_WEBHOOK_SECRET)
        .update(body)
        .digest("hex"),
    },
    body,
  });
  if (!answer.ok) throw new Error(`The webhook was answered ${answer.status}`);
  return payment;
}

type Answer = (id: string, body: unknown, key: string) => unknown;
const ROUTES: [method: string, path: RegExp, answer: Answer][] = [
  ["GET", /^\/$/, () => ({ ok: true })],
  ["POST", /^\/stand-in\/orders\/(\w+)\/pay$/, (id) => pay(id)],
  [
    "POST",
    /^\/v1\/orders$/,
    (_id, body) => {
      const order = newOrder(orderRequestSchema.parse(body));
      orders.set(order.id, order);
      return order;
    },
  ],
  ["GET", /^\/v1\/orders\/(\w+)$/, (id) => known(orders, id)],
  [
    "GET",
    /^\/v1\/orders\/(\w+)\/payments$/,
    (id) => {
      known(orders, id);
      return collection(
        [...payments.values()].filter((payment) => payment.order_id === id),
      );
    },
  ],
  ["GET", /^\/v1\/payments\/(\w+)$/, (id) => known(payments, id)],
  [
    "GET",
    /^\/v1\/payments\/(\w+)\/refunds$/,
    (id) => collection(refundsOf(known(payments, id).id)),
  ],
  [
    "POST",
    /^\/v1\/payments\/(\w+)\/refund$/,
    (id, body, key) => refund(id, key, body),
  ],
  ["POST", /^\/v1\/customers$/, () => ({ id: gatewayId("cust") })],
];

function answerTo(method: string, path: string, body: string, key: string) {
  for (const [verb, pattern, answer] of ROUTES) {
    const match = verb === method ? pattern.exec(path) : null;
    if (match) {
      return answer(match[1] ?? "", body ? JSON.parse(body) : {}, key);
    }
  }
  throw new Refused(`The stand-in does not know ${method} ${path}`);
}

assertLocalTargets();
createServer((request, response) => {
  const reply = (status: number, body: unknown) => {
    response.writeHead(status, { "Content-Type": "application/json" });
    response.end(JSON.stringify(body));
  };
  const { pathname } = new URL(request.url ?? "/", "http://localhost");
  const key = String(
    request.headers["x-refund-idempotency"] ?? gatewayId("key"),
  );
  text(request)
    .then((body) => answerTo(request.method ?? "GET", pathname, body, key))
    .then((answer) => reply(200, answer))
    .catch((error: unknown) => {
      const invalid = error instanceof z.ZodError ? 400 : 500;
      const status = error instanceof Refused ? error.status : invalid;
      console.error(`[razorpay stand-in] ${request.method} ${pathname}`, error);
      reply(status, {
        error: {
          code: status < 500 ? "BAD_REQUEST_ERROR" : "SERVER_ERROR",
          description: error instanceof Error ? error.message : String(error),
        },
      });
    });
}).listen(RAZORPAY_PORT, "127.0.0.1");
