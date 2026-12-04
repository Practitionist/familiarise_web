/**
 * A capture no booking can take is parked once, on Postgres: a ₹500 capture whose order no row names puts its
 * cash in UNAPPLIED_RECEIPTS under the gateway payment id, writes one operator finding keyed on that id, is
 * listed once on Stuck work, is never refunded, and a redelivery or the sweeper's re-drive writes nothing new.
 */
import { randomUUID } from "node:crypto";
import prisma from "../../../lib/prisma";
import {
  deliverSigned,
  gatewayOrders,
  redriveStored,
  signWebhooksWithSuiteSecret,
  storedCaptureRows,
} from "./harness-webhook";

jest.mock("next/server", () =>
  jest.requireActual("./harness-webhook").afterCollectorMock(),
);
jest.mock("../../../lib/novu", () =>
  jest.requireActual("../../fixtures/noop-module").noopModule(),
);
jest.mock("../../../lib/payments/core/razorpay", () =>
  jest.requireActual("./harness-webhook").razorpayClientMock(),
);

import { readNeedsAttention } from "../../../lib/backoffice/needs-attention";

signWebhooksWithSuiteSecret();

const PRICE_PAISE = 50_000;
const unixSeconds = (at: Date) => Math.floor(at.getTime() / 1000);
const gatewayId = (prefix: string) =>
  `${prefix}_${randomUUID().replaceAll("-", "").slice(0, 14)}`;

/** A signed `payment.captured` for a ₹500 payment on `orderId`, which the gateway also answers for. */
function capturedOn(orderId: string, currency = "INR") {
  const payment = {
    id: gatewayId("pay"),
    entity: "payment",
    amount: PRICE_PAISE,
    currency,
    status: "captured",
    order_id: orderId,
    method: "card",
    notes: {},
    created_at: unixSeconds(new Date(Date.now() - 60_000)),
  };
  gatewayOrders.set(orderId, payment);
  return {
    payment,
    event: {
      entity: "event",
      account_id: "acc_dbtier",
      event: "payment.captured",
      contains: ["payment"],
      created_at: unixSeconds(new Date()),
      payload: { payment: { entity: payment } },
    },
  };
}

/** The journal parked under the gateway payment id, as account kind, direction and paise. */
async function parkedJournal(gatewayPaymentId: string) {
  const journal = await prisma.ledgerTransaction.findUnique({
    where: { idempotencyKey: `unapplied:${gatewayPaymentId}` },
    select: {
      kind: true,
      paymentId: true,
      entries: {
        select: {
          direction: true,
          amountPaise: true,
          account: { select: { kind: true } },
        },
      },
    },
  });
  if (!journal) return null;
  return {
    kind: journal.kind,
    paymentId: journal.paymentId,
    lines: journal.entries
      .map((e) => [e.account.kind, e.direction, Number(e.amountPaise)])
      .sort(),
  };
}

const findings = (gatewayPaymentId: string) =>
  prisma.systemEvent.findMany({
    where: { correlationId: `unapplied-capture:${gatewayPaymentId}` },
    select: { category: true, severity: true, message: true, context: true },
  });

async function listedUnapplied() {
  const queue = (await readNeedsAttention()).find(
    (q) => q.key === "unappliedCaptures",
  );
  if (!queue?.items) throw new Error("unappliedCaptures read failed");
  return [...queue.items.oldest, ...queue.items.newest];
}

it("parks a ₹500 capture that matches no order once, lists it once, and never re-drives or refunds it", async () => {
  const orderId = gatewayId("order_unmatched");
  const { payment, event } = capturedOn(orderId);

  await deliverSigned(event);
  // Razorpay retries under the same event id; a dashboard replay or a second delivery carries a new one.
  await deliverSigned(event);
  const rows = await storedCaptureRows(payment.id);
  expect(rows).toHaveLength(2);
  for (const row of rows) {
    expect(row).toMatchObject({ processed: true, error: null });
  }
  await redriveStored(payment.id);

  expect(await parkedJournal(payment.id)).toEqual({
    kind: "UNAPPLIED_RECEIPT",
    paymentId: null,
    lines: [
      ["GATEWAY_CLEARING", "DEBIT", PRICE_PAISE],
      ["UNAPPLIED_RECEIPTS", "CREDIT", PRICE_PAISE],
    ],
  });
  const written = await findings(payment.id);
  expect(written).toHaveLength(1);
  expect(written[0]).toMatchObject({
    category: "PAYMENT",
    severity: "ERROR",
    context: {
      gatewayPaymentId: payment.id,
      orderId,
      amount: PRICE_PAISE,
      currency: "INR",
      reason: "NO_MATCHING_ORDER",
    },
  });
  expect(
    await prisma.payment.count({ where: { gatewayPaymentId: payment.id } }),
  ).toBe(0);

  const listed = (await listedUnapplied()).filter((i) => i.id === payment.id);
  expect(listed).toEqual([
    expect.objectContaining({
      state: "No order matches this capture",
      lastError: expect.stringContaining("₹500.00"),
    }),
  ]);
});
