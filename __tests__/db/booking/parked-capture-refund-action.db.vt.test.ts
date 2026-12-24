/**
 * Refund to source from Stuck work, on Postgres, through the real console route with only the gateway's REST API
 * faked. One click returns what a parked capture holds and closes the row when the gateway says it is processed;
 * repeated or racing clicks make one gateway refund; a refund the bank fails reopens the row for a fresh key; a
 * dashboard refund already made is netted first; a pending one refuses the click. A capture not in INR goes back
 * in its own currency and touches no rupee entry. Postgres refuses an over-refund.
 */
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { PlatformRole } from "@prisma/client";
import type { BackofficeSurface } from "../../../lib/auth/backoffice-permissions";
import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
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
} from "./harness-webhook.vt";
import {
  listedFor,
  parkedRupeeCapture,
  parkedUsdCapture,
  heldFor,
  reversalsOf,
  rupeeJournalsOf,
} from "./harness-parked.vt";
import { closeUnpaidSeatOrdersAfterAll } from "./harness-seats";

/** The console user each request acts as. */
const mockActor = vi.hoisted(() => ({
  id: "",
  role: "ADMIN" as PlatformRole,
  signedInAt: new Date(),
}));
/** Every refund the fake gateway holds, as its account listing returns them. */
const mockListedRefunds = vi.hoisted(
  () => () => [...refundsAt.values()].flat(),
);

vi.mock("next/server", async () =>
  (
    await vi.importActual<typeof import("./harness-webhook.vt")>(
      "./harness-webhook.vt",
    )
  ).afterCollectorMock(),
);
vi.mock("../../../lib/novu", async () =>
  (
    await vi.importActual<typeof import("../../fixtures/noop-module.vt")>(
      "../../fixtures/noop-module.vt",
    )
  ).noopModule(),
);
vi.mock("../../../lib/novu/stage-then-attempt", async () =>
  (
    await vi.importActual<typeof import("./harness-edges.vt")>(
      "./harness-edges.vt",
    )
  ).noFlushMock(),
);
vi.mock("../../../lib/payments/core/razorpay", async () => ({
  ...(await (
    await vi.importActual<typeof import("./harness-webhook.vt")>(
      "./harness-webhook.vt",
    )
  ).razorpayClientMock()),
  listRazorpayRefundsCreatedBetween: async () => mockListedRefunds(),
}));
vi.mock("../../../lib/payments/index", async () =>
  (
    await vi.importActual<typeof import("./harness-edges.vt")>(
      "./harness-edges.vt",
    )
  ).orderGatewayMock(),
);
vi.mock("../../../lib/rate-limit", async () =>
  (
    await vi.importActual<typeof import("./harness-edges.vt")>(
      "./harness-edges.vt",
    )
  ).rateLimitMock(),
);
vi.mock("../../../lib/compliance/dpdp", async () =>
  (
    await vi.importActual<typeof import("./harness-edges.vt")>(
      "./harness-edges.vt",
    )
  ).consentGrantedMock(),
);
vi.mock("../../../lib/backoffice/money-limit", async () =>
  (
    await vi.importActual<typeof import("./harness-edges.vt")>(
      "./harness-edges.vt",
    )
  ).moneyBudgetMock(),
);
vi.mock("../../../lib/auth-helpers", async () => {
  const { NextResponse } =
    await vi.importActual<typeof import("next/server")>("next/server");
  const { hasBackofficePermission } = await vi.importActual<
    typeof import("../../../lib/auth/backoffice-permissions")
  >("../../../lib/auth/backoffice-permissions");
  return {
    ...(await vi.importActual<typeof import("../../../lib/auth-helpers")>(
      "../../../lib/auth-helpers",
    )),
    requireBackofficeSurface: async (surface: BackofficeSurface) =>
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
import { discoverGatewayRefunds } from "../../../lib/payments/discovery/refund-discovery";
import { readEntityTrace } from "../../../lib/backoffice/entity-trace";

signWebhooksWithSuiteSecret();
const seatedOn = closeUnpaidSeatOrdersAfterAll();

/** The gateway's refunds of each payment, and every refund request it was sent. */
const refundsAt = vi.hoisted(() => new Map<string, GatewayRefund[]>());
const refundRequests: Array<{
  gatewayPaymentId: string;
  idempotencyKey: string | null;
  body: Record<string, unknown>;
}> = [];
const byKey = new Map<string, GatewayRefund>();
const bodyByKey = new Map<string, Record<string, unknown>>();
/**
 * How the gateway behaves: what it answers a new refund with, anything it does before it answers, a refusal of
 * the next request, losing the next request before or after it creates the refund, a listing that does not show
 * refunds yet, and anything it does when a payment's refunds are first listed.
 */
const gateway: {
  answers: GatewayRefund["status"];
  beforeAnswer:
    ((refund: GatewayRefund, payment: CapturedPayment) => Promise<void>) | null;
  refuseNext: boolean;
  loseNext: "before" | "after" | null;
  listLags: boolean;
  onFirstList: ((gatewayPaymentId: string) => Promise<void>) | null;
} = {
  answers: "pending",
  beforeAnswer: null,
  refuseNext: false,
  loseNext: null,
  listLags: false,
  onFirstList: null,
};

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
    const onFirst = gateway.onFirstList;
    if (onFirst) {
      gateway.onFirstList = null;
      await onFirst(listed[1]);
    }
    const items =
      skip > 0 || gateway.listLags ? [] : (refundsAt.get(listed[1]) ?? []);
    return json({ items });
  }
  const created = /\/payments\/([^/?]+)\/refund$/.exec(href);
  if (created && init?.method === "POST") {
    const idempotencyKey = new Headers(init.headers).get(
      "X-Refund-Idempotency",
    );
    const body = JSON.parse(String(init.body)) as Record<string, unknown>;
    refundRequests.push({ gatewayPaymentId: created[1], idempotencyKey, body });
    if (gateway.refuseNext) {
      gateway.refuseNext = false;
      return new Response(
        JSON.stringify({
          error: {
            code: "BAD_REQUEST_ERROR",
            description: "The refund amount is invalid",
          },
        }),
        { status: 400, headers: { "content-type": "application/json" } },
      );
    }
    const lose = gateway.loseNext;
    gateway.loseNext = null;
    if (lose === "before") throw new TypeError("fetch failed");
    // Razorpay refuses a key it has seen with any other body.
    const sentBody = idempotencyKey ? bodyByKey.get(idempotencyKey) : undefined;
    if (sentBody !== undefined && !isDeepStrictEqual(sentBody, body)) {
      return new Response(
        JSON.stringify({
          error: {
            code: "BAD_REQUEST_ERROR",
            description:
              "Different request with the same idempotency key has already been processed",
          },
        }),
        { status: 409, headers: { "content-type": "application/json" } },
      );
    }
    if (idempotencyKey) bodyByKey.set(idempotencyKey, body);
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
    if (lose === "after") throw new TypeError("fetch failed");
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
      body: JSON.stringify({ gatewayPaymentId, confirm: "REFUND", ...body }),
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
  Object.assign(gateway, {
    answers: "pending",
    beforeAnswer: null,
    refuseNext: false,
    loseNext: null,
    listLags: false,
    onFirstList: null,
  });
});

it("one click refunds the ₹500, the processed webhook closes the row in the admin's name, and a second click asks the gateway nothing", async () => {
  const { payment } = await parkedRupeeCapture();

  const first = await click(payment.id);
  expect(first.status).toBe(200);
  const { opsActionId } = (await first.json()) as { opsActionId: string };
  expect(requestsFor(payment.id)).toEqual([
    expect.objectContaining({
      idempotencyKey: `parked-${payment.id}-1`,
      body: expect.objectContaining({
        amount: SEAT_PRICE,
        receipt: `parked_${payment.id}_1`,
        speed: "normal",
      }),
    }),
  ]);
  // Until the gateway says processed, the row stays listed as pending with its button disabled.
  expect(await listedFor(payment.id)).toEqual([
    expect.objectContaining({
      state: "Refund of ₹500.00 pending at the gateway",
      action: expect.objectContaining({ step: "waiting" }),
    }),
  ]);
  expect(await heldFor(payment.id)).toBe(SEAT_PRICE);

  const [sent] = refundsAt.get(payment.id) ?? [];
  await deliverSigned(refundEventOf(payment, atGateway(sent, "processed")));

  expect(await heldFor(payment.id)).toBe(0);
  expect(await reversalsOf(payment.id)).toBe(1);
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
  expect(await reversalsOf(payment.id)).toBe(1);
});

it("a processed webhook that lands before the click records its answer gives one reversal, one closure and the admin's name", async () => {
  const { payment } = await parkedRupeeCapture();
  gateway.beforeAnswer = async (refund, refunded) => {
    await deliverSigned(
      refundEventOf(refunded, { ...refund, status: "processed" }),
    );
  };

  const res = await click(payment.id);

  expect(res.status).toBe(200);
  const { opsActionId } = (await res.json()) as { opsActionId: string };
  expect(await heldFor(payment.id)).toBe(0);
  expect(await reversalsOf(payment.id)).toBe(1);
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

it("a refund the gateway answers for in another currency than the capture's is not recorded", async () => {
  const { payment } = await parkedRupeeCapture();
  gateway.answers = "processed";
  gateway.beforeAnswer = async (refund) => {
    Object.assign(refund, { currency: "USD" });
  };

  const res = await click(payment.id);

  expect(res.status).toBe(502);
  expect(await parkedRow(payment.id)).toMatchObject({
    status: "REFUND_PENDING",
    refundedMinor: 0,
    closedAt: null,
    refunds: [],
  });
  expect(await heldFor(payment.id)).toBe(SEAT_PRICE);
  expect(await reversalsOf(payment.id)).toBe(0);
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
  const { payment } = await parkedRupeeCapture();
  await click(payment.id);
  const [failed] = refundsAt.get(payment.id) ?? [];

  await deliverSigned(refundEventOf(payment, atGateway(failed, "failed")));

  expect(await listedFor(payment.id)).toEqual([
    expect.objectContaining({
      state: "No order matches this capture",
      action: expect.objectContaining({ step: "first_attempt" }),
    }),
  ]);
  expect(await heldFor(payment.id)).toBe(SEAT_PRICE);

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
  const { payment } = await parkedRupeeCapture();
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
  expect(await heldFor(payment.id)).toBe(0);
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

it("a USD capture goes back at once as USD 500.00 in its own minor units, with two ADMIN rows, and touches no rupee entry", async () => {
  const { seat, captured } = await parkedUsdCapture("EXPIRED", seatedOn);
  await seedUser("ADMIN");

  const res = await click(seat.paymentId);
  expect(res.status).toBe(200);
  const [request] = requestsFor(seat.paymentId);
  expect(request.body).toMatchObject({ amount: captured.amount });
  expect(request.body).not.toHaveProperty("currency");

  const [sent] = refundsAt.get(seat.paymentId) ?? [];
  await deliverSigned(refundEventOf(captured, atGateway(sent, "processed")));

  expect(await listedFor(seat.paymentId)).toEqual([]);
  expect(await rupeeJournalsOf(seat.paymentId)).toBe(0);
  expect(
    await prisma.refund.count({ where: { paymentId: seat.order.id } }),
  ).toBe(0);
});

describe("one console attempt at a time", () => {
  /** The audit rows of the console's refund attempts on a capture, oldest first. */
  const attemptsOn = (gatewayPaymentId: string) =>
    prisma.opsActionLog.findMany({
      where: { action: "refund.parked-capture", targetId: gatewayPaymentId },
      orderBy: { createdAt: "asc" },
      select: { id: true },
    });

  /** Moves the capture's claim back past the time a gateway call can still be answering. */
  const ageClaim = (gatewayPaymentId: string) =>
    prisma.parkedCapture.update({
      where: { gatewayPaymentId },
      data: { claimedAt: new Date(Date.now() - 60 * 60_000) },
    });

  it("two clicks at once, with a dashboard refund's failure recorded between their reads, ask the gateway once", async () => {
    const { payment } = await parkedRupeeCapture();
    gateway.onFirstList = async (gatewayPaymentId) => {
      const failed = gatewayRefund(payment, 10_000, "failed");
      refundsAt.set(gatewayPaymentId, [failed]);
      await deliverSigned(refundEventOf(payment, failed));
    };

    const answers = await Promise.all([click(payment.id), click(payment.id)]);

    expect(answers.map((r) => r.status).sort()).toEqual([200, 409]);
    expect(requestsFor(payment.id)).toEqual([
      expect.objectContaining({ idempotencyKey: `parked-${payment.id}-1` }),
    ]);
  });

  it("a definite refusal by the gateway releases the claim, and the next click asks under the next key", async () => {
    const { payment } = await parkedRupeeCapture();
    gateway.refuseNext = true;

    const refused = await click(payment.id);

    expect(refused.status).toBe(502);
    expect(await refused.json()).toMatchObject({ code: "GATEWAY_REFUSED" });
    expect(await listedFor(payment.id)).toEqual([
      expect.objectContaining({
        state: "No order matches this capture",
        action: expect.objectContaining({ step: "first_attempt" }),
      }),
    ]);

    expect((await click(payment.id)).status).toBe(200);
    expect(requestsFor(payment.id).map((r) => r.idempotencyKey)).toEqual([
      `parked-${payment.id}-1`,
      `parked-${payment.id}-2`,
    ]);
  });

  it("a request whose answer is lost holds the claim, a click is refused, and discovery records the refund in the first action's name", async () => {
    const { payment } = await parkedRupeeCapture();
    gateway.loseNext = "after";
    gateway.listLags = true;

    expect((await click(payment.id)).status).toBe(502);
    const [first] = await attemptsOn(payment.id);
    expect(await listedFor(payment.id)).toEqual([
      expect.objectContaining({
        action: expect.objectContaining({ step: "waiting" }),
      }),
    ]);
    const again = await click(payment.id);
    expect(again.status).toBe(409);
    expect(await again.json()).toMatchObject({ code: "REFUND_IN_PROGRESS" });
    expect(requestsFor(payment.id)).toHaveLength(1);

    gateway.listLags = false;
    await discoverGatewayRefunds(() => false);

    const row = await parkedRow(payment.id);
    expect(row).toMatchObject({ status: "REFUND_PENDING" });
    expect(row.refunds).toEqual([
      expect.objectContaining({ status: "PENDING", opsActionId: first.id }),
    ]);
  });

  it("the queue offers to send again only once a reservation the gateway never answered is stale, and the resend is the same request", async () => {
    const { payment } = await parkedRupeeCapture();
    gateway.loseNext = "before";
    expect((await click(payment.id)).status).toBe(502);

    expect(await listedFor(payment.id)).toEqual([
      expect.objectContaining({
        state: "Refund of ₹500.00 pending at the gateway",
        action: expect.objectContaining({ step: "waiting" }),
      }),
    ]);
    await ageClaim(payment.id);
    expect(await listedFor(payment.id)).toEqual([
      expect.objectContaining({
        state:
          "Refund of ₹500.00 got no answer from the gateway; sending it again cannot refund twice",
        action: expect.objectContaining({
          step: "resend_attempt",
          heldText: "₹500.00",
        }),
      }),
    ]);

    expect((await click(payment.id)).status).toBe(200);
    const [sent, resent] = requestsFor(payment.id);
    expect(resent).toEqual(sent);
    expect(await listedFor(payment.id)).toEqual([
      expect.objectContaining({
        action: expect.objectContaining({ step: "waiting" }),
      }),
    ]);
  });

  it("a refund pending at the gateway keeps the action waiting however old the reservation, and a click is refused", async () => {
    const { payment } = await parkedRupeeCapture();
    gateway.loseNext = "before";
    await click(payment.id);
    await deliverSigned(
      refundEventOf(payment, gatewayRefund(payment, 10_000, "pending")),
    );
    await ageClaim(payment.id);

    expect(await listedFor(payment.id)).toEqual([
      expect.objectContaining({
        state: "Refund of ₹100.00 pending at the gateway",
        action: expect.objectContaining({ step: "waiting" }),
      }),
    ]);
    const res = await click(payment.id);
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ code: "REFUND_IN_PROGRESS" });
    expect(requestsFor(payment.id)).toHaveLength(1);
  });

  it("a resend the queue offered, for a refund the gateway made but the database had not recorded, ends in a truthful answer and no second refund", async () => {
    const { payment } = await parkedRupeeCapture();
    gateway.loseNext = "after";
    gateway.listLags = true;
    expect((await click(payment.id)).status).toBe(502);
    await ageClaim(payment.id);
    expect(await listedFor(payment.id)).toEqual([
      expect.objectContaining({
        action: expect.objectContaining({ step: "resend_attempt" }),
      }),
    ]);

    gateway.listLags = false;
    const res = await click(payment.id);

    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ code: "REFUND_IN_PROGRESS" });
    expect(requestsFor(payment.id)).toHaveLength(1);
    expect(refundsAt.get(payment.id)).toHaveLength(1);
    expect(await listedFor(payment.id)).toEqual([
      expect.objectContaining({
        action: expect.objectContaining({ step: "waiting" }),
      }),
    ]);
  });

  it("a request lost before it reached the gateway holds the claim until it is stale; the repeat click asks again under the same key", async () => {
    const { payment } = await parkedRupeeCapture();
    gateway.loseNext = "before";

    expect((await click(payment.id)).status).toBe(502);
    expect((await click(payment.id)).status).toBe(409);
    await ageClaim(payment.id);
    const retry = await click(payment.id);

    expect(retry.status).toBe(200);
    expect(requestsFor(payment.id).map((r) => r.idempotencyKey)).toEqual([
      `parked-${payment.id}-1`,
      `parked-${payment.id}-1`,
    ]);
    expect((await parkedRow(payment.id)).refunds).toEqual([
      expect.objectContaining({ status: "PENDING" }),
    ]);
  });

  it("a repeat click the gateway answers with the first click's refund records it in the first action's name", async () => {
    const { payment } = await parkedRupeeCapture();
    gateway.loseNext = "after";
    gateway.listLags = true;
    await click(payment.id);
    await ageClaim(payment.id);

    const retry = await click(payment.id);

    expect(retry.status).toBe(200);
    const [sent, resent] = requestsFor(payment.id);
    expect(resent.idempotencyKey).toBe(sent.idempotencyKey);
    expect(resent.body).toEqual(sent.body);
    const [first, second] = await attemptsOn(payment.id);
    expect(second).toBeDefined();
    expect((await parkedRow(payment.id)).refunds).toEqual([
      expect.objectContaining({ opsActionId: first.id }),
    ]);
  });
});

it("the trace of a capture no order names, opened by its gateway payment id, shows the capture, its refund and the admin who asked for it", async () => {
  const { payment } = await parkedRupeeCapture();
  gateway.answers = "processed";
  const res = await click(payment.id);
  const { opsActionId } = (await res.json()) as { opsActionId: string };

  const trace = await readEntityTrace({
    kind: "payment",
    id: payment.id,
    viewer: { userId: adminId, role: "ADMIN", seesSystemEvents: true },
  });

  expect(trace).not.toBeNull();
  const statuses = trace?.rows.map((r) => r.status) ?? [];
  expect(statuses).toEqual(
    expect.arrayContaining([
      "Capture parked: no booking or invoice can take it",
      "Refund to source succeeded",
      "Parked capture refunded in full",
      "Console: refund.parked-capture",
    ]),
  );
  expect(trace?.rows).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        source: "opsAction",
        actor: expect.any(String),
      }),
      expect.objectContaining({
        source: "refund",
        detail: expect.stringContaining(`console action ${opsActionId}`),
      }),
    ]),
  );
  expect(await listedFor(payment.id)).toEqual([]);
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

  it("refuses a console claim on a row that is not pending, a claim without its time, and an attempt count going back", async () => {
    const row = await parked();
    await expect(
      prisma.parkedCapture.update({
        where: { id: row.id },
        data: { claimOpsActionId: randomUUID(), claimedAt: new Date() },
      }),
    ).rejects.toThrow(/parked_capture_claim/);
    await expect(
      prisma.parkedCapture.update({
        where: { id: row.id },
        data: { status: "REFUND_PENDING", claimOpsActionId: randomUUID() },
      }),
    ).rejects.toThrow(/parked_capture_claim/);
    await prisma.parkedCapture.update({
      where: { id: row.id },
      data: { consoleAttempts: 2 },
    });
    await expect(
      prisma.parkedCapture.update({
        where: { id: row.id },
        data: { consoleAttempts: 1 },
      }),
    ).rejects.toThrow(/never reuses a console attempt/);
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
