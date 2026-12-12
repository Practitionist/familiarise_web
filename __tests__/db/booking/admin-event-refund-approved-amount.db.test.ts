/**
 * A whole-event refund held for a second admin never pays more than was approved, on real Postgres through
 * the real admin route, the approval route and the refund writer. It is priced by the run's own seat plan;
 * a run that finds less refundable pays the lower figure and alerts once, and one that finds more is refused.
 */
import { randomUUID } from "node:crypto";
import { NextRequest } from "next/server";
import prisma from "../../../lib/prisma";
import { handleRefundCreated } from "../../../app/api/webhooks/utils";
import { seedUser } from "../seed";
import { seedHost } from "./harness";
import { opsAdmin, refundDoor } from "./harness-edges";
import { seedHeldSeat, seedWebinar } from "./harness-seats";
import { seatClassBuyer, seedClassUnderWay } from "./harness-class-series";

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
jest.mock("../../../lib/email/render", () =>
  jest.requireActual("./harness-edges").renderedEmailMock(),
);
jest.mock("../../../lib/rate-limit", () =>
  jest.requireActual("./harness-edges").rateLimitMock(),
);
jest.mock("../../../lib/stream/access-revocation", () =>
  jest.requireActual("../../fixtures/noop-module").noopModule(),
);
const mockSentryMessage = jest.fn();
jest.mock("../../../lib/observability/report", () => ({
  ...jest.requireActual("../../../lib/observability/report"),
  reportSentryMessage: (...a: unknown[]) => mockSentryMessage(...a),
}));

import { POST as adminRefund } from "../../../app/api/admin/refunds/route";
import { POST as issueRefund } from "../../../app/api/admin/refunds/issue/route";
import { POST as approveProposal } from "../../../app/api/admin/ops-proposals/[id]/approve/route";

let proposer = "";
let approver = "";
beforeAll(async () => {
  proposer = (await seedUser("ADMIN")).userId;
  approver = (await seedUser("ADMIN")).userId;
});
beforeEach(() => {
  opsAdmin.id = proposer;
  mockCreateRefund.mockClear();
  mockSentryMessage.mockClear();
  const writer = jest.requireActual(
    "../../../lib/payments/operations/booking-refund",
  ) as { refundBookingPayment: (...a: unknown[]) => unknown };
  refundDoor.refundBookingPayment.mockReset();
  refundDoor.refundBookingPayment.mockImplementation(
    writer.refundBookingPayment,
  );
});

/** A ₹20,000 webinar with two paid seats. */
async function webinarOfTwo() {
  const webinar = await seedWebinar({ capacity: 20, price: 2_000_000 });
  const seat = () =>
    seedHeldSeat(webinar, {
      status: "SUCCEEDED",
      expiresAt: null,
      pricePaise: 2_000_000,
    });
  return { webinar, first: await seat(), second: await seat() };
}

/** The Ops panel's whole-event refund; above ₹25,000 it answers 202 with the proposal. */
const refundEvent = (body: { classId: string } | { webinarId: string }) =>
  adminRefund(
    new NextRequest("https://x.test/api/admin/refunds", {
      method: "POST",
      headers: { "Idempotency-Key": `event-${randomUUID()}` },
      body: JSON.stringify({ ...body, reason: "the host never showed" }),
    }),
    { params: Promise.resolve({}) },
  );

async function proposed(
  body: { classId: string } | { webinarId: string },
): Promise<{ proposalId: string; amountPaise: number }> {
  const res = await refundEvent(body);
  expect(res.status).toBe(202);
  const { proposalId } = (await res.json()) as { proposalId: string };
  const row = await prisma.opsActionProposal.findUniqueOrThrow({
    where: { id: proposalId },
    select: { amountPaise: true },
  });
  return { proposalId, amountPaise: Number(row.amountPaise) };
}

const approve = (proposalId: string) => {
  opsAdmin.id = approver;
  return approveProposal(
    new NextRequest(
      `https://x.test/api/admin/ops-proposals/${proposalId}/approve`,
      {
        method: "POST",
        body: JSON.stringify({ reason: "checked the roster" }),
      },
    ),
    { params: Promise.resolve({ id: proposalId }) },
  );
};

/** A single-payment partial refund through the issue door. */
async function partialRefund(paymentId: string, amountPaise: number) {
  const res = await issueRefund(
    new NextRequest("https://x.test/api/admin/refunds/issue", {
      method: "POST",
      body: JSON.stringify({
        paymentId,
        amountPaise,
        idempotencyKey: randomUUID(),
        reason: "goodwill for a late start",
      }),
    }),
    { params: Promise.resolve({}) },
  );
  expect(res.status).toBe(200);
}

/** The run's alerts that it paid less than was cleared. */
const belowClearedAlerts = () =>
  mockSentryMessage.mock.calls.filter(
    ([, opts]) => (opts as { op?: string }).op === "refund.event.below-cleared",
  );

const settledRefundsOf = async (paymentId: string) =>
  (
    await prisma.refund.findMany({
      where: { paymentId, status: "SUCCEEDED" },
      select: { amountPaise: true },
      orderBy: { createdAt: "asc" },
    })
  ).map((r) => Number(r.amountPaise));

describe("a held whole-webinar refund", () => {
  it("approved at ₹40,000 and run after a ₹5,000 partial refund pays the ₹35,000 left and alerts once", async () => {
    const { webinar, first, second } = await webinarOfTwo();
    const held = await proposed({ webinarId: webinar.webinarId });
    expect(held.amountPaise).toBe(4_000_000);
    opsAdmin.id = proposer;
    await partialRefund(first.payment.id, 500_000);
    mockCreateRefund.mockClear();

    const res = await approve(held.proposalId);

    expect(res.status).toBe(200);
    expect(
      mockCreateRefund.mock.calls.map(([p]) => p.amount).sort((a, b) => a - b),
    ).toEqual([1_500_000, 2_000_000]);
    expect(await settledRefundsOf(first.payment.id)).toEqual([
      500_000, 1_500_000,
    ]);
    expect(await settledRefundsOf(second.payment.id)).toEqual([2_000_000]);
    expect(belowClearedAlerts()).toEqual([
      [
        expect.any(String),
        expect.objectContaining({
          extra: expect.objectContaining({
            clearedPaise: 4_000_000,
            plannedPaise: 3_500_000,
          }),
        }),
      ],
    ]);
  });

  it("approved at ₹35,000 while ₹5,000 was pending is refused when that refund fails, moving nothing", async () => {
    const { webinar, first, second } = await webinarOfTwo();
    const gatewayId = `rfnd_dbtier_${randomUUID()}`;
    mockCreateRefund.mockImplementationOnce(async (params) => ({
      refundId: gatewayId,
      amount: params.amount,
      currency: "INR",
      status: "PENDING" as const,
    }));
    await partialRefund(first.payment.id, 500_000);
    const held = await proposed({ webinarId: webinar.webinarId });
    expect(held.amountPaise).toBe(3_500_000);
    await handleRefundCreated(
      gatewayId,
      first.payment.paymentIntent,
      500_000,
      "INR",
      "failed",
    );
    mockCreateRefund.mockClear();

    const res = await approve(held.proposalId);

    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({
      code: "REFUND_QUOTE_CHANGED",
      clearedPaise: 3_500_000,
      quotePaise: 4_000_000,
    });
    expect(mockCreateRefund).not.toHaveBeenCalled();
    expect(await settledRefundsOf(first.payment.id)).toEqual([]);
    expect(await settledRefundsOf(second.payment.id)).toEqual([]);
    expect(
      await prisma.payment.count({
        where: {
          id: { in: [first.payment.id, second.payment.id] },
          refundOwedKey: { not: null },
        },
      }),
    ).toBe(0);
  });
});

describe("a held whole-class refund", () => {
  it("is priced at the ₹30,000 its seat was not delivered, not the ₹40,000 paid, and pays exactly that with no alert", async () => {
    const shape = { price: 4_000_000, sessions: 8, delivered: 2 };
    const cls = await seedClassUnderWay(await seedHost(), shape);
    const seat = await seatClassBuyer(cls, shape);

    const held = await proposed({ classId: cls.classId });
    expect(held.amountPaise).toBe(3_000_000);

    const res = await approve(held.proposalId);

    expect(res.status).toBe(200);
    expect(await settledRefundsOf(seat.paymentId)).toEqual([3_000_000]);
    expect(belowClearedAlerts()).toEqual([]);
  });
});
