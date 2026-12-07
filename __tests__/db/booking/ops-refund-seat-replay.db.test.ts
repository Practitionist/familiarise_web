/**
 * A booking refund decides its seat once, as its row settles SUCCEEDED, whichever path settles it:
 * the live refund writer or the refund webhook. Only settled refunds count as returned, and the
 * decision, the REFUNDED stamp and the revocation intent commit with the settle or not at all.
 * An Ops full refund sends only the figure that was priced or approved, refused if the balance moved since.
 */
import { randomUUID } from "node:crypto";
import { NextRequest } from "next/server";
import prisma from "../../../lib/prisma";
import { handleRefundCreated } from "../../../app/api/webhooks/utils";
import { refundablePaymentPaise } from "../../../lib/backoffice/refund-doors";
import { seedUser } from "../seed";
import { opsAdmin, refundDoor } from "./harness-edges";
import { seedHeldSeat, seedWebinar } from "./harness-seats";

jest.mock("../../../lib/auth-helpers", () =>
  jest.requireActual("./harness-edges").opsAdminAuthMock(),
);
jest.mock("../../../lib/backoffice/money-limit", () =>
  jest.requireActual("./harness-edges").moneyBudgetMock(),
);
const mockCreateRefund = jest.fn(async (params: { amount: number }) => ({
  refundId: `rfnd_dbtier_${randomUUID()}`,
  amount: params.amount,
  currency: "INR",
  status: "SUCCEEDED" as "SUCCEEDED" | "PENDING",
}));
jest.mock("../../../lib/payments/index", () => ({
  __esModule: true,
  createRefund: (params: { amount: number }) => mockCreateRefund(params),
}));
jest.mock("../../../lib/novu", () =>
  jest.requireActual("../../fixtures/noop-module").noopModule(),
);
jest.mock("../../../lib/novu/service", () =>
  jest.requireActual("../../fixtures/noop-module").noopModule(),
);
jest.mock("../../../lib/novu/stage-then-attempt", () =>
  jest.requireActual("./harness-edges").noFlushMock(),
);
jest.mock("../../../lib/email/render", () => ({
  __esModule: true,
  renderEmail: async () => ({ html: "<p>rendered</p>", text: "rendered" }),
}));
jest.mock("../../../lib/rate-limit", () =>
  jest.requireActual("./harness-edges").rateLimitMock(),
);
const mockRevokeSeat = jest.fn(async () => undefined);
jest.mock("../../../lib/stream/access-revocation", () => ({
  revokeRefundedSeatAccess: () => mockRevokeSeat(),
}));
/** The real in-transaction intent writer, which a case can make fail once. */
const mockIntentInTx = jest.fn();
jest.mock("../../../lib/stream/revocation-intents", () => {
  const actual = jest.requireActual("../../../lib/stream/revocation-intents");
  return {
    ...actual,
    persistRefundRevocationInTx: (...a: unknown[]) => mockIntentInTx(...a),
  };
});

import { POST as issueRefund } from "../../../app/api/admin/refunds/issue/route";
import { POST as approveProposal } from "../../../app/api/admin/ops-proposals/[id]/approve/route";

beforeAll(async () => {
  opsAdmin.id = (await seedUser("ADMIN")).userId;
});
beforeEach(() => {
  mockCreateRefund.mockClear();
  mockRevokeSeat.mockClear();
  mockIntentInTx.mockReset();
  mockIntentInTx.mockImplementation(
    jest.requireActual("../../../lib/stream/revocation-intents")
      .persistRefundRevocationInTx,
  );
  const writer = jest.requireActual(
    "../../../lib/payments/operations/booking-refund",
  ) as { refundBookingPayment: (...a: unknown[]) => unknown };
  refundDoor.refundBookingPayment.mockReset();
  refundDoor.refundBookingPayment.mockImplementation(
    writer.refundBookingPayment,
  );
});

/** A ₹500 webinar seat its buyer has paid for. */
async function paidSeat() {
  const webinar = await seedWebinar({ capacity: 20, price: 50_000 });
  const held = await seedHeldSeat(webinar, {
    status: "SUCCEEDED",
    expiresAt: null,
  });
  return { webinar, ...held };
}

const issue = (body: Record<string, unknown>) =>
  issueRefund(
    new NextRequest("https://x.test/api/admin/refunds/issue", {
      method: "POST",
      body: JSON.stringify({ reason: "goodwill for a late start", ...body }),
    }),
    { params: Promise.resolve({}) },
  );

it("resending a ₹100 partial refund's key with no amount replays it and keeps the ₹500 seat", async () => {
  const { webinar, buyer, payment } = await paidSeat();
  const idempotencyKey = randomUUID();

  const first = await issue({
    paymentId: payment.id,
    idempotencyKey,
    amountPaise: 10_000,
  });
  expect(first.status).toBe(200);
  const { result } = (await first.json()) as { result: { refundId: string } };

  const replay = await issue({ paymentId: payment.id, idempotencyKey });
  expect(replay.status).toBe(200);
  expect(((await replay.json()) as { result: unknown }).result).toMatchObject({
    refundId: result.refundId,
    amountRefundedPaise: 10_000,
  });

  const refunds = await prisma.refund.findMany({
    where: { paymentId: payment.id },
    select: { amountPaise: true, status: true, metadata: true },
  });
  expect(
    refunds.map((r) => ({ ...r, amountPaise: Number(r.amountPaise) })),
  ).toEqual([
    expect.objectContaining({
      amountPaise: 10_000,
      status: "SUCCEEDED",
      metadata: expect.objectContaining({ endsSeat: false }),
    }),
  ]);
  expect(mockCreateRefund).toHaveBeenCalledTimes(1);
  expect(mockRevokeSeat).not.toHaveBeenCalled();
  expect(
    await prisma.appointmentParticipant.findFirstOrThrow({
      where: { appointmentId: webinar.appointmentId, userId: buyer.userId },
      select: { status: true },
    }),
  ).toEqual({ status: "CONFIRMED" });
});

it("keeps the seat when a concurrent ₹400 refund fails while this ₹100 one is at the gateway", async () => {
  const { webinar, buyer, payment } = await paidSeat();
  const other = await prisma.refund.create({
    data: {
      paymentId: payment.id,
      amountPaise: BigInt(40_000),
      status: "PENDING",
      refundId: `pending_dbtier_${randomUUID()}`,
      paymentGateway: "RAZORPAY",
    },
  });
  // At this refund's reservation the other was still out; it fails before the gateway answers.
  mockCreateRefund.mockImplementationOnce(async (params) => {
    await prisma.refund.updateMany({
      where: { id: other.id, status: "PENDING" },
      data: { status: "FAILED", failedAt: new Date() },
    });
    return {
      refundId: `rfnd_dbtier_${randomUUID()}`,
      amount: params.amount,
      currency: "INR",
      status: "SUCCEEDED" as const,
    };
  });

  const res = await issue({
    paymentId: payment.id,
    idempotencyKey: randomUUID(),
    amountPaise: 10_000,
  });

  expect(res.status).toBe(200);
  expect(
    await prisma.refund.findFirstOrThrow({
      where: { paymentId: payment.id, status: "SUCCEEDED" },
      select: { metadata: true },
    }),
  ).toMatchObject({ metadata: expect.objectContaining({ endsSeat: false }) });
  expect(mockRevokeSeat).not.toHaveBeenCalled();
  expect(
    await prisma.appointmentParticipant.findFirstOrThrow({
      where: { appointmentId: webinar.appointmentId, userId: buyer.userId },
      select: { status: true },
    }),
  ).toEqual({ status: "CONFIRMED" });
});

/** The gateway accepts the refund and answers PENDING under this id. */
const gatewayPending = (refundId: string) =>
  mockCreateRefund.mockImplementationOnce(async (params) => ({
    refundId,
    amount: params.amount,
    currency: "INR",
    status: "PENDING" as const,
  }));
const seatOf = (appointmentId: string, userId: string) =>
  prisma.appointmentParticipant.findFirstOrThrow({
    where: { appointmentId, userId },
    select: { status: true },
  });
const rowOf = (paymentId: string, amountPaise: number) =>
  prisma.refund.findFirstOrThrow({
    where: { paymentId, amountPaise: BigInt(amountPaise) },
    select: { id: true, status: true, metadata: true, cascadedAt: true },
  });
const revocationIntents = (refundRowId: string) =>
  prisma.streamRevocationRetry.count({
    where: { kind: "REFUND_ACCESS_REVOKE", planId: refundRowId },
  });

/** The second operator's refund: a ₹100 partial, or Full with no amount, which sends what the ₹400 left. */
const SECOND_REFUND = {
  "a ₹100 partial": { amountPaise: 10_000 },
  "an Ops Full refund": {},
} as const;

it.each<[keyof typeof SECOND_REFUND, string, "processed" | "failed", string]>([
  [
    "a ₹100 partial",
    "its webhook settle ends the seat",
    "processed",
    "REFUNDED",
  ],
  ["a ₹100 partial", "its failure leaves the seat kept", "failed", "CONFIRMED"],
  [
    "an Ops Full refund",
    "its webhook settle ends the seat",
    "processed",
    "REFUNDED",
  ],
  [
    "an Ops Full refund",
    "its failure leaves the seat kept",
    "failed",
    "CONFIRMED",
  ],
])(
  "%s that settles while a ₹400 refund is PENDING keeps the ₹500 seat; then %s",
  async (second, _case, event, seat) => {
    const { webinar, buyer, payment } = await paidSeat();
    const gatewayId = `rfnd_dbtier_${randomUUID()}`;
    gatewayPending(gatewayId);
    await issue({
      paymentId: payment.id,
      idempotencyKey: randomUUID(),
      amountPaise: 40_000,
    });
    const res = await issue({
      paymentId: payment.id,
      idempotencyKey: randomUUID(),
      ...SECOND_REFUND[second],
    });
    expect(res.status).toBe(200);

    expect(await rowOf(payment.id, 10_000)).toMatchObject({
      status: "SUCCEEDED",
      metadata: expect.objectContaining({ endsSeat: false }),
    });
    expect(await seatOf(webinar.appointmentId, buyer.userId)).toEqual({
      status: "CONFIRMED",
    });
    expect(await rowOf(payment.id, 40_000)).toMatchObject({
      status: "PENDING",
    });

    await handleRefundCreated(
      gatewayId,
      payment.paymentIntent,
      40_000,
      "INR",
      event,
    );

    const settled = await rowOf(payment.id, 40_000);
    expect(settled).toMatchObject({
      status: event === "processed" ? "SUCCEEDED" : "FAILED",
    });
    expect(await seatOf(webinar.appointmentId, buyer.userId)).toEqual({
      status: seat,
    });
    expect(await revocationIntents(settled.id)).toBe(
      event === "processed" ? 1 : 0,
    );
  },
);

it("a full refund whose gateway call timed out ends the seat when the webhook settles its reservation", async () => {
  const { webinar, buyer, payment } = await paidSeat();
  // Razorpay took the refund, but the HTTP call dropped before it answered.
  mockCreateRefund.mockImplementationOnce(async () => {
    throw new Error("socket hang up");
  });
  await issue({ paymentId: payment.id, idempotencyKey: randomUUID() });
  const reservation = await rowOf(payment.id, 50_000);
  expect(reservation).toMatchObject({ status: "PENDING" });
  expect(await seatOf(webinar.appointmentId, buyer.userId)).toEqual({
    status: "CONFIRMED",
  });

  await handleRefundCreated(
    `rfnd_dbtier_${randomUUID()}`,
    payment.paymentIntent,
    50_000,
    "INR",
    "processed",
    undefined,
    { reservationId: reservation.id },
  );

  expect(await rowOf(payment.id, 50_000)).toMatchObject({
    status: "SUCCEEDED",
    metadata: expect.objectContaining({ endsSeat: true }),
  });
  expect(await seatOf(webinar.appointmentId, buyer.userId)).toEqual({
    status: "REFUNDED",
  });
  expect(await revocationIntents(reservation.id)).toBe(1);
});

it("a settle whose revocation intent fails rolls the SUCCEEDED flip back, and the next settle decides", async () => {
  const { webinar, buyer, payment } = await paidSeat();
  const gatewayId = `rfnd_dbtier_${randomUUID()}`;
  gatewayPending(gatewayId);
  await issue({ paymentId: payment.id, idempotencyKey: randomUUID() });
  mockIntentInTx.mockRejectedValueOnce(new Error("revocation table down"));
  const settle = () =>
    handleRefundCreated(
      gatewayId,
      payment.paymentIntent,
      50_000,
      "INR",
      "processed",
    );

  await expect(settle()).rejects.toThrow("revocation table down");
  const rolledBack = await rowOf(payment.id, 50_000);
  expect(rolledBack).toMatchObject({ status: "PENDING", cascadedAt: null });
  expect(rolledBack.metadata).not.toHaveProperty("endsSeat");
  expect(await seatOf(webinar.appointmentId, buyer.userId)).toEqual({
    status: "CONFIRMED",
  });

  await settle();
  expect(await rowOf(payment.id, 50_000)).toMatchObject({
    status: "SUCCEEDED",
    metadata: expect.objectContaining({ endsSeat: true }),
  });
  expect(await seatOf(webinar.appointmentId, buyer.userId)).toEqual({
    status: "REFUNDED",
  });
  expect(await revocationIntents(rolledBack.id)).toBe(1);
});

it("a webhook row that settled before the live bind inherits the reservation's intent and ends the seat", async () => {
  const { webinar, buyer, payment } = await paidSeat();
  const gatewayId = `rfnd_dbtier_${randomUUID()}`;
  // Razorpay's webhook lands first and, without our notes, records its own SUCCEEDED row.
  mockCreateRefund.mockImplementationOnce(async (params) => {
    await handleRefundCreated(
      gatewayId,
      payment.paymentIntent,
      params.amount,
      "INR",
      "processed",
    );
    return {
      refundId: gatewayId,
      amount: params.amount,
      currency: "INR",
      status: "SUCCEEDED" as const,
    };
  });
  const writer = jest.requireActual(
    "../../../lib/payments/operations/booking-refund",
  ) as typeof import("../../../lib/payments/operations/booking-refund");

  // ₹250 of the ₹500, with no partial rule: the refund ends the seat. Both rows fit the payment until the bind.
  await writer.refundBookingPayment({
    paymentId: payment.id,
    amountPaise: 25_000,
    reason: "cancellation",
    dedupeKey: `cancel:${randomUUID()}`,
  });

  const rows = await prisma.refund.findMany({
    where: { paymentId: payment.id },
    select: { id: true, refundId: true, status: true, metadata: true },
  });
  expect(rows).toEqual([
    expect.objectContaining({
      refundId: gatewayId,
      status: "SUCCEEDED",
      metadata: expect.objectContaining({ endsSeat: true }),
    }),
  ]);
  expect(await seatOf(webinar.appointmentId, buyer.userId)).toEqual({
    status: "REFUNDED",
  });
  expect(await revocationIntents(rows[0]?.id ?? "")).toBe(1);
});

/** A webinar seat paid at `pricePaise`, with a ₹10,000 refund of it still PENDING at the gateway. */
async function seatWithPendingRefund(pricePaise: number) {
  const webinar = await seedWebinar({ capacity: 20, price: pricePaise });
  const held = await seedHeldSeat(webinar, {
    status: "SUCCEEDED",
    expiresAt: null,
    pricePaise,
  });
  const pending = await prisma.refund.create({
    data: {
      paymentId: held.payment.id,
      amountPaise: BigInt(1_000_000),
      status: "PENDING",
      refundId: `pending_dbtier_${randomUUID()}`,
      paymentGateway: "RAZORPAY",
    },
  });
  return { webinar, ...held, pending };
}
const failRefund = (id: string) =>
  prisma.refund.updateMany({
    where: { id, status: "PENDING" },
    data: { status: "FAILED", failedAt: new Date() },
  });

it("a full refund of a ₹30,000 seat priced at ₹20,000 while ₹10,000 is pending sends ₹20,000 when that refund fails before the writer", async () => {
  const { webinar, buyer, payment, pending } =
    await seatWithPendingRefund(3_000_000);
  const writer = refundDoor.refundBookingPayment.getMockImplementation()!;
  refundDoor.refundBookingPayment.mockImplementationOnce(
    async (...a: unknown[]) => {
      await failRefund(pending.id);
      return writer(...a);
    },
  );

  const res = await issue({
    paymentId: payment.id,
    idempotencyKey: randomUUID(),
  });

  expect(res.status).toBe(200);
  expect(mockCreateRefund).toHaveBeenCalledTimes(1);
  expect(mockCreateRefund).toHaveBeenCalledWith(
    expect.objectContaining({ amount: 2_000_000 }),
  );
  const succeeded = await prisma.refund.findMany({
    where: { paymentId: payment.id, status: "SUCCEEDED" },
    select: { amountPaise: true, metadata: true },
  });
  expect(
    succeeded.map((r) => ({ ...r, amountPaise: Number(r.amountPaise) })),
  ).toEqual([
    expect.objectContaining({
      amountPaise: 2_000_000,
      metadata: expect.objectContaining({ endsSeat: false }),
    }),
  ]);
  expect(await seatOf(webinar.appointmentId, buyer.userId)).toEqual({
    status: "CONFIRMED",
  });
  expect(await refundablePaymentPaise(payment.id)).toBe(1_000_000);
});

describe("a full refund held for a second admin runs only at the amount approved", () => {
  let proposer = "";
  let approver = "";
  beforeAll(async () => {
    proposer = opsAdmin.id;
    approver = (await seedUser("ADMIN")).userId;
  });
  afterEach(() => {
    opsAdmin.id = proposer;
  });

  /** A ₹40,000 seat with ₹10,000 pending: its full refund of ₹30,000 is held. */
  async function proposed() {
    const seat = await seatWithPendingRefund(4_000_000);
    const res = await issue({
      paymentId: seat.payment.id,
      idempotencyKey: randomUUID(),
    });
    expect(res.status).toBe(202);
    const { proposalId } = (await res.json()) as { proposalId: string };
    expect(await proposalOf(proposalId)).toMatchObject({
      status: "PROPOSED",
      amountPaise: 3_000_000,
    });
    return { ...seat, proposalId };
  }
  const proposalOf = (id: string) =>
    prisma.opsActionProposal.findUniqueOrThrow({
      where: { id },
      select: { status: true, amountPaise: true, decisionReason: true },
    });
  const approve = (proposalId: string) => {
    opsAdmin.id = approver;
    return approveProposal(
      new NextRequest(
        `https://x.test/api/admin/ops-proposals/${proposalId}/approve`,
        {
          method: "POST",
          body: JSON.stringify({ reason: "checked the refund" }),
        },
      ),
      { params: Promise.resolve({ id: proposalId }) },
    );
  };

  it.each([
    [
      "grew, as the pending ₹10,000 failed",
      (seat: Awaited<ReturnType<typeof seatWithPendingRefund>>) =>
        failRefund(seat.pending.id),
      1,
    ],
    [
      "shrank, as ₹15,000 more was refunded",
      (seat: Awaited<ReturnType<typeof seatWithPendingRefund>>) =>
        prisma.refund.create({
          data: {
            paymentId: seat.payment.id,
            amountPaise: BigInt(1_500_000),
            status: "SUCCEEDED",
            refundId: `rfnd_dbtier_${randomUUID()}`,
            paymentGateway: "RAZORPAY",
          },
        }),
      2,
    ],
  ])(
    "is refused when the balance %s since approval, moving nothing",
    async (_moved, move, refundRows) => {
      const seat = await proposed();
      await move(seat);

      const res = await approve(seat.proposalId);

      expect(res.status).toBe(409);
      expect(await res.json()).toMatchObject({
        code: "REFUND_QUOTE_CHANGED",
        clearedPaise: 3_000_000,
      });
      expect(mockCreateRefund).not.toHaveBeenCalled();
      expect(
        await prisma.refund.count({ where: { paymentId: seat.payment.id } }),
      ).toBe(refundRows);
      expect(
        await seatOf(seat.webinar.appointmentId, seat.buyer.userId),
      ).toEqual({ status: "CONFIRMED" });
      expect(await proposalOf(seat.proposalId)).toMatchObject({
        status: "APPROVED",
        decisionReason: expect.stringContaining(
          "execution failed: REFUND_QUOTE_CHANGED",
        ),
      });
    },
  );

  it("sends the approved ₹30,000 when the balance is unchanged", async () => {
    const seat = await proposed();

    const res = await approve(seat.proposalId);

    expect(res.status).toBe(200);
    expect(mockCreateRefund).toHaveBeenCalledTimes(1);
    expect(mockCreateRefund).toHaveBeenCalledWith(
      expect.objectContaining({ amount: 3_000_000 }),
    );
    expect(await proposalOf(seat.proposalId)).toMatchObject({
      status: "EXECUTED",
    });
  });
});
