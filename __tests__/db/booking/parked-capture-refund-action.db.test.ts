/**
 * Refund to source from Stuck work, on Postgres, through the real console route with only the gateway's REST API
 * faked. One click returns what a parked capture holds and closes the row when the gateway says it is processed;
 * repeated or racing clicks make one gateway refund; a refund the bank fails reopens the row for a fresh key; a
 * dashboard refund already made is netted first; a pending one refuses the click. A capture not in INR waits for a
 * second admin, goes back in its own currency and touches no rupee entry. Postgres refuses an over-refund.
 */
import { randomUUID } from "node:crypto";
import { NextRequest } from "next/server";
import prisma from "../../../lib/prisma";
import { seedUser } from "../seed";
import {
  deliverSigned,
  gatewayKeysForSuite,
  gatewayOrders,
  gatewayRefund,
  gatewayRest,
  refundEventOf,
  SEAT_PRICE,
  signWebhooksWithSuiteSecret,
  type CapturedPayment,
  type GatewayRefund,
} from "./harness-webhook";
import {
  listedFor,
  parkedRupeeCapture,
  parkedUsdCapture,
  reversalsSince,
  unappliedHeldPaise,
} from "./harness-parked";
import { closeUnpaidSeatOrdersAfterAll } from "./harness-seats";

/** The console user each request acts as. */
const mockActor = { id: "", role: "ADMIN", signedInAt: new Date() };

jest.mock("next/server", () =>
  jest.requireActual("./harness-webhook").afterCollectorMock(),
);
jest.mock("../../../lib/novu", () =>
  jest.requireActual("../../fixtures/noop-module").noopModule(),
);
jest.mock("../../../lib/novu/stage-then-attempt", () =>
  jest.requireActual("./harness-edges").noFlushMock(),
);
jest.mock("../../../lib/payments/core/razorpay", () =>
  jest.requireActual("./harness-webhook").razorpayClientMock(),
);
jest.mock("../../../lib/payments/index", () =>
  jest.requireActual("./harness-edges").orderGatewayMock(),
);
jest.mock("../../../lib/payments/webhooks/ensure-channels", () =>
  jest.requireActual("./harness-edges").channelsEnsuredMock(),
);
jest.mock("../../../lib/rate-limit", () =>
  jest.requireActual("./harness-edges").rateLimitMock(),
);
jest.mock("../../../lib/compliance/dpdp", () =>
  jest.requireActual("./harness-edges").consentGrantedMock(),
);
jest.mock("../../../lib/backoffice/money-limit", () =>
  jest.requireActual("./harness-edges").moneyBudgetMock(),
);
jest.mock("../../../lib/auth-helpers", () => {
  const { NextResponse } = jest.requireActual("next/server");
  const { hasBackofficePermission } = jest.requireActual(
    "../../../lib/auth/backoffice-permissions",
  );
  return {
    ...jest.requireActual("../../../lib/auth-helpers"),
    requireBackofficeSurface: async (surface: string) =>
      hasBackofficePermission(mockActor.role, surface)
        ? {
            session: {
              user: { id: mockActor.id, role: mockActor.role },
              session: { createdAt: mockActor.signedInAt },
            },
          }
        : {
            error: NextResponse.json(
              { error: "Forbidden", code: "FORBIDDEN" },
              { status: 403 },
            ),
          },
  };
});

import { POST as refundToSource } from "../../../app/api/admin/refunds/parked-capture/route";
import { POST as approveProposal } from "../../../app/api/admin/ops-proposals/[id]/approve/route";

signWebhooksWithSuiteSecret();
const seatedOn = closeUnpaidSeatOrdersAfterAll();

/** The gateway's refunds of each payment, and every refund request it was sent. */
const refundsAt = new Map<string, GatewayRefund[]>();
const refundRequests: Array<{
  gatewayPaymentId: string;
  idempotencyKey: string | null;
  body: Record<string, unknown>;
}> = [];
const byKey = new Map<string, GatewayRefund>();
/** What the gateway answers a new refund with, and anything it does before it answers. */
const gateway: {
  answers: GatewayRefund["status"];
  beforeAnswer:
    ((refund: GatewayRefund, payment: CapturedPayment) => Promise<void>) | null;
} = { answers: "pending", beforeAnswer: null };

const json = (body: unknown) =>
  new Response(JSON.stringify(body), {
    status: 200,
    headers: { "content-type": "application/json" },
  });

const paymentNamed = (gatewayPaymentId: string) => {
  const payment = [...gatewayOrders.values()].find(
    (p) => p.id === gatewayPaymentId,
  );
  if (!payment) throw new Error(`no gateway payment ${gatewayPaymentId}`);
  return payment;
};

/** Razorpay's refund REST: list a payment's refunds, and create one under an idempotency key. */
async function fakeGateway(
  url: string | URL | Request,
  init?: RequestInit,
): Promise<Response> {
  const href = String(url);
  const listed = /\/payments\/([^/?]+)\/refunds\?/.exec(href);
  if (listed) {
    const skip = Number(new URL(href).searchParams.get("skip") ?? "0");
    return json({ items: skip > 0 ? [] : (refundsAt.get(listed[1]) ?? []) });
  }
  const created = /\/payments\/([^/?]+)\/refund$/.exec(href);
  if (created && init?.method === "POST") {
    const idempotencyKey = new Headers(init.headers).get(
      "X-Refund-Idempotency",
    );
    const body = JSON.parse(String(init.body)) as Record<string, unknown>;
    refundRequests.push({ gatewayPaymentId: created[1], idempotencyKey, body });
    const replay = idempotencyKey ? byKey.get(idempotencyKey) : undefined;
    if (replay) return json(replay);
    const payment = paymentNamed(created[1]);
    const refund: GatewayRefund = {
      ...gatewayRefund(payment, Number(body.amount), gateway.answers),
      notes: body.notes as Record<string, string>,
      receipt: typeof body.receipt === "string" ? body.receipt : null,
    };
    if (idempotencyKey) byKey.set(idempotencyKey, refund);
    refundsAt.set(payment.id, [...(refundsAt.get(payment.id) ?? []), refund]);
    if (gateway.beforeAnswer) await gateway.beforeAnswer(refund, payment);
    return json(refund);
  }
  return gatewayRest(url);
}
gatewayKeysForSuite(fakeGateway as typeof fetch);

/** The gateway's own record of a refund now has `status`; returns the refund as it now reads. */
function atGateway(refund: GatewayRefund, status: GatewayRefund["status"]) {
  Object.assign(refund, { status });
  return refund;
}

const requestsFor = (gatewayPaymentId: string) =>
  refundRequests.filter((r) => r.gatewayPaymentId === gatewayPaymentId);

/** The Stuck work dialog's request for `gatewayPaymentId`. */
const click = (
  gatewayPaymentId: string,
  body: Record<string, unknown> = { reason: "buyer paid for no booking" },
) =>
  refundToSource(
    new NextRequest("https://x.test/api/admin/refunds/parked-capture", {
      method: "POST",
      body: JSON.stringify({ gatewayPaymentId, ...body }),
    }),
    { params: Promise.resolve({}) },
  );

const parkedRow = (gatewayPaymentId: string) =>
  prisma.parkedCapture.findUniqueOrThrow({
    where: { gatewayPaymentId },
    select: {
      status: true,
      refundedMinor: true,
      closedAt: true,
      refunds: {
        orderBy: { createdAt: "asc" },
        select: {
          gatewayRefundId: true,
          amountMinor: true,
          status: true,
          opsActionId: true,
        },
      },
    },
  });

let adminId = "";
beforeAll(async () => {
  adminId = (await seedUser("ADMIN")).userId;
});
beforeEach(() => {
  Object.assign(mockActor, {
    id: adminId,
    role: "ADMIN",
    signedInAt: new Date(),
  });
  Object.assign(gateway, { answers: "pending", beforeAnswer: null });
});

it("one click refunds the ₹500, the processed webhook closes the row in the admin's name, and a second click asks the gateway nothing", async () => {
  const { payment, held } = await parkedRupeeCapture();
  const since = new Date();

  const first = await click(payment.id);
  expect(first.status).toBe(200);
  const { opsActionId } = (await first.json()) as { opsActionId: string };
  expect(requestsFor(payment.id)).toEqual([
    expect.objectContaining({
      idempotencyKey: `parked-${payment.id}-1`,
      body: expect.objectContaining({
        amount: SEAT_PRICE,
        receipt: `parked_${payment.id}_1`,
      }),
    }),
  ]);
  // Until the gateway says processed, the row stays listed as pending with its button disabled.
  expect(await listedFor(payment.id)).toEqual([
    expect.objectContaining({
      state: "Refund of ₹500.00 pending at the gateway",
      action: expect.objectContaining({ pending: true }),
    }),
  ]);
  expect(await unappliedHeldPaise()).toBe(held + SEAT_PRICE);

  const [sent] = refundsAt.get(payment.id) ?? [];
  await deliverSigned(refundEventOf(payment, atGateway(sent, "processed")));

  expect(await unappliedHeldPaise()).toBe(held);
  expect(await reversalsSince(since)).toBe(1);
  expect(await listedFor(payment.id)).toEqual([]);
  expect(await parkedRow(payment.id)).toMatchObject({
    status: "REFUNDED",
    refundedMinor: SEAT_PRICE,
    closedAt: expect.any(Date),
    refunds: [
      {
        gatewayRefundId: sent.id,
        amountMinor: SEAT_PRICE,
        status: "SUCCEEDED",
        opsActionId,
      },
    ],
  });
  expect(
    await prisma.opsActionLog.findUniqueOrThrow({
      where: { id: opsActionId },
      select: { actorUserId: true, action: true, targetId: true, after: true },
    }),
  ).toMatchObject({
    actorUserId: adminId,
    action: "refund.parked-capture",
    targetId: payment.id,
    after: expect.objectContaining({ status: "SUCCEEDED", attempt: 1 }),
  });

  const again = await click(payment.id);
  expect(again.status).toBe(200);
  expect(requestsFor(payment.id)).toHaveLength(1);
  expect(await reversalsSince(since)).toBe(1);
});

it("a processed webhook that lands before the click records its answer gives one reversal, one closure and the admin's name", async () => {
  const { payment, held } = await parkedRupeeCapture();
  const since = new Date();
  gateway.beforeAnswer = async (refund, refunded) => {
    await deliverSigned(
      refundEventOf(refunded, { ...refund, status: "processed" }),
    );
  };

  const res = await click(payment.id);

  expect(res.status).toBe(200);
  const { opsActionId } = (await res.json()) as { opsActionId: string };
  expect(await unappliedHeldPaise()).toBe(held);
  expect(await reversalsSince(since)).toBe(1);
  expect(await parkedRow(payment.id)).toMatchObject({
    status: "REFUNDED",
    refunds: [expect.objectContaining({ status: "SUCCEEDED", opsActionId })],
  });
  expect(
    await prisma.systemEvent.count({
      where: {
        correlationId: `unapplied-capture:${payment.id}`,
        message: { startsWith: "GATEWAY_CAPTURE_REFUNDED" },
      },
    }),
  ).toBe(1);
});

it("two clicks at once make one gateway refund", async () => {
  const { payment } = await parkedRupeeCapture();

  const answers = await Promise.all([click(payment.id), click(payment.id)]);

  for (const res of answers) expect([200, 409]).toContain(res.status);
  expect(new Set(requestsFor(payment.id).map((r) => r.idempotencyKey))).toEqual(
    new Set([`parked-${payment.id}-1`]),
  );
  expect(refundsAt.get(payment.id)).toHaveLength(1);
  expect((await parkedRow(payment.id)).refunds).toHaveLength(1);
});

it("a refund the bank fails reopens the row, and the next click asks under a fresh key", async () => {
  const { payment, held } = await parkedRupeeCapture();
  await click(payment.id);
  const [failed] = refundsAt.get(payment.id) ?? [];

  await deliverSigned(refundEventOf(payment, atGateway(failed, "failed")));

  expect(await listedFor(payment.id)).toEqual([
    expect.objectContaining({
      state: "No order matches this capture",
      action: expect.objectContaining({ pending: false }),
    }),
  ]);
  expect(await unappliedHeldPaise()).toBe(held + SEAT_PRICE);

  const retry = await click(payment.id);

  expect(retry.status).toBe(200);
  expect(requestsFor(payment.id).map((r) => r.idempotencyKey)).toEqual([
    `parked-${payment.id}-1`,
    `parked-${payment.id}-2`,
  ]);
  expect((await parkedRow(payment.id)).refunds.map((r) => r.status)).toEqual([
    "FAILED",
    "PENDING",
  ]);
});

it("after a ₹200 refund made at the dashboard, one click refunds the remaining ₹300 and the processed webhook closes the row", async () => {
  const { payment, held } = await parkedRupeeCapture();
  const dashboard = gatewayRefund(payment, 20_000, "processed");
  refundsAt.set(payment.id, [dashboard]);
  gateway.answers = "processed";

  const res = await click(payment.id);

  expect(res.status).toBe(200);
  expect(requestsFor(payment.id)).toEqual([
    expect.objectContaining({
      body: expect.objectContaining({ amount: 30_000 }),
    }),
  ]);
  expect(await unappliedHeldPaise()).toBe(held);
  expect(await parkedRow(payment.id)).toMatchObject({
    status: "REFUNDED",
    refundedMinor: SEAT_PRICE,
    refunds: [
      { gatewayRefundId: dashboard.id, amountMinor: 20_000, opsActionId: null },
      expect.objectContaining({ amountMinor: 30_000, status: "SUCCEEDED" }),
    ],
  });
  expect(await listedFor(payment.id)).toEqual([]);
});

it("while a dashboard refund is pending at the gateway the click is refused and nothing is asked", async () => {
  const { payment } = await parkedRupeeCapture();
  refundsAt.set(payment.id, [gatewayRefund(payment, SEAT_PRICE, "pending")]);

  const res = await click(payment.id);

  expect(res.status).toBe(409);
  expect(await res.json()).toMatchObject({ code: "REFUND_IN_PROGRESS" });
  expect(requestsFor(payment.id)).toEqual([]);
});

it("a USD capture waits for a second admin, then goes back as USD 500.00 in its own minor units and touches no rupee entry", async () => {
  const { seat, captured } = await parkedUsdCapture("EXPIRED", seatedOn);
  const second = (await seedUser("ADMIN")).userId;
  const since = new Date();

  const proposed = await click(seat.paymentId);
  expect(proposed.status).toBe(202);
  const { proposalId } = (await proposed.json()) as { proposalId: string };
  expect(requestsFor(seat.paymentId)).toEqual([]);

  mockActor.id = second;
  const approved = await approveProposal(
    new NextRequest(
      `https://x.test/api/admin/ops-proposals/${proposalId}/approve`,
      {
        method: "POST",
        body: JSON.stringify({ reason: "checked the USD capture" }),
      },
    ),
    { params: Promise.resolve({ id: proposalId }) },
  );
  expect(approved.status).toBe(200);
  const [request] = requestsFor(seat.paymentId);
  expect(request.body).toMatchObject({ amount: captured.amount });
  expect(request.body).not.toHaveProperty("currency");

  const [sent] = refundsAt.get(seat.paymentId) ?? [];
  await deliverSigned(refundEventOf(captured, atGateway(sent, "processed")));

  expect(await listedFor(seat.paymentId)).toEqual([]);
  expect(
    await prisma.ledgerTransaction.count({
      where: { postedAt: { gte: since } },
    }),
  ).toBe(0);
  expect(
    await prisma.refund.count({ where: { paymentId: seat.order.id } }),
  ).toBe(0);
});

describe("the door refuses before asking the gateway", () => {
  it.each([
    [
      "a session signed in over 15 minutes ago",
      (): void => {
        mockActor.signedInAt = new Date(Date.now() - 60 * 60_000);
      },
      {},
      403,
      "REAUTH_REQUIRED",
    ],
    [
      "a staff member",
      (): void => {
        mockActor.role = "STAFF";
      },
      {},
      403,
      "FORBIDDEN",
    ],
    [
      "a request with no reason",
      (): void => undefined,
      { reason: undefined },
      400,
      "INVALID_BODY",
    ],
  ] as const)("%s", async (_who, actAs, body, status, code) => {
    const { payment } = await parkedRupeeCapture();
    actAs();

    const res = await click(payment.id, {
      reason: "buyer paid for no booking",
      ...body,
    });

    expect(res.status).toBe(status);
    expect(await res.json()).toMatchObject({ code });
    expect(requestsFor(payment.id)).toEqual([]);
    expect(await listedFor(payment.id)).toHaveLength(1);
  });
});

describe("Postgres keeps a parked capture whole", () => {
  async function parked() {
    const { payment } = await parkedRupeeCapture();
    return prisma.parkedCapture.findUniqueOrThrow({
      where: { gatewayPaymentId: payment.id },
      select: { id: true, gatewayPaymentId: true },
    });
  }

  it("refuses a refunded total above what was captured", async () => {
    const row = await parked();
    await expect(
      prisma.$transaction(async (tx) => {
        await tx.parkedCaptureRefund.create({
          data: {
            parkedCaptureId: row.id,
            gatewayRefundId: `rfnd_${randomUUID()}`,
            amountMinor: BigInt(SEAT_PRICE + 1),
            status: "SUCCEEDED",
          },
        });
        await tx.parkedCapture.update({
          where: { id: row.id },
          data: { refundedMinor: SEAT_PRICE + 1 },
        });
      }),
    ).rejects.toThrow(/parked_capture_amounts/);
  });

  it("refuses a refunded total its SUCCEEDED refunds do not add up to", async () => {
    const row = await parked();
    await expect(
      prisma.parkedCaptureRefund.create({
        data: {
          parkedCaptureId: row.id,
          gatewayRefundId: `rfnd_${randomUUID()}`,
          amountMinor: BigInt(20_000),
          status: "SUCCEEDED",
        },
      }),
    ).rejects.toThrow(/records 0 refunded but its refunds returned 20000/);
  });

  it("refuses closing a row that is not refunded in full", async () => {
    const row = await parked();
    await expect(
      prisma.parkedCapture.update({
        where: { id: row.id },
        data: { status: "REFUNDED", closedAt: new Date() },
      }),
    ).rejects.toThrow(/parked_capture_closed_iff_refunded/);
  });

  it("refuses a change to what was captured, and the deletion of an open row", async () => {
    const row = await parked();
    await expect(
      prisma.parkedCapture.update({
        where: { id: row.id },
        data: { currency: "USD" },
      }),
    ).rejects.toThrow(/keeps the capture it was parked for/);
    await expect(
      prisma.parkedCapture.update({
        where: { id: row.id },
        data: { amountMinor: BigInt(1) },
      }),
    ).rejects.toThrow(/keeps the capture it was parked for/);
    await expect(
      prisma.parkedCapture.delete({ where: { id: row.id } }),
    ).rejects.toThrow(/cannot be deleted/);
  });

  it("keeps one row per gateway payment", async () => {
    const row = await parked();
    await expect(
      prisma.parkedCapture.create({
        data: {
          gatewayPaymentId: row.gatewayPaymentId,
          gatewayOrderId: "",
          reason: "NO_MATCHING_ORDER",
          currency: "INR",
          amountMinor: BigInt(SEAT_PRICE),
        },
      }),
    ).rejects.toThrow(/Unique constraint/);
  });
});
