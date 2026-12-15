/**
 * A class session's refund whose gateway refund a webhook row already holds when the door binds it, on real
 * Postgres: the door adopts the webhook row and retires its reservation, and the session's hold on the session
 * return ledger moves to the row that survives, so the refund's failure later gives the session back.
 */
import "./harness-cancel-route";
import { randomUUID } from "node:crypto";
import prisma from "../../../lib/prisma";
import { seedHost } from "./harness";
import { seatClassBuyer, seedClassUnderWay } from "./harness-class-series";
import { refundOnRowsEachTest } from "./harness-refunds";

/** The gateway's refund call: the webhook row for this refund commits first, then it answers PENDING. */
const mockGateway = { refundId: "", before: async () => undefined };
jest.mock("../../../lib/payments/index", () => ({
  ...jest.requireActual("../../../lib/payments/index"),
  createRefund: async (params: { amount?: number }) => {
    await mockGateway.before();
    return {
      refundId: mockGateway.refundId,
      amount: params.amount ?? 0,
      currency: "INR",
      status: "PENDING",
    };
  },
}));

import { refundPayment } from "../../../lib/payments/operations/refund";
import { handleRefundCreated } from "../../../app/api/webhooks/utils";

const UNIT = 100_000;

refundOnRowsEachTest();

it("a ₹3,000 seat's ₹1,000 refund of session 2 adopts the webhook's row: session 2 is held once, and the bank's failure gives it back", async () => {
  const host = await seedHost();
  const shape = { price: 3 * UNIT, sessions: 3, delivered: 1 };
  const cls = await seedClassUnderWay(host, shape);
  const seat = await seatClassBuyer(cls, shape);
  const session2 = cls.occurrenceIds[1];
  const payment = await prisma.payment.findUniqueOrThrow({
    where: { id: seat.paymentId },
    select: { paymentIntent: true },
  });
  const refundId = `rfnd_dbtier_${randomUUID()}`;
  const webhook = (status: string) =>
    handleRefundCreated(refundId, payment.paymentIntent, UNIT, "INR", status);
  mockGateway.refundId = refundId;
  // The gateway's own event, keyed on the real refund id, commits before the door binds it.
  mockGateway.before = async () => {
    await webhook("pending");
  };

  await refundPayment({
    sessionReturn: { kind: "session", occurrenceId: session2 },
    paymentId: seat.paymentId,
    amountPaise: UNIT,
    reason: "class session refund",
    initiatedByUserId: null,
    dedupeKey: `occ:${session2}:pay:${seat.paymentId}`,
    keepSeat: true,
  });

  const refunds = await prisma.refund.findMany({
    where: { paymentId: seat.paymentId },
    select: { id: true, refundId: true, status: true },
  });
  expect(refunds).toEqual([
    expect.objectContaining({ refundId, status: "PENDING" }),
  ]);
  const held = async () =>
    Number(
      (
        await prisma.sessionReturn.findFirstOrThrow({
          where: { paymentId: seat.paymentId, ordinal: 2 },
          select: { returnedPaise: true },
        })
      ).returnedPaise,
    );
  expect(await held()).toBe(UNIT);
  const onSurvivor = await prisma.sessionReturnEntry.aggregate({
    where: { refundId: refunds[0].id },
    _sum: { deltaPaise: true },
  });
  expect(Number(onSurvivor._sum.deltaPaise)).toBe(UNIT);

  await webhook("failed");
  expect(await held()).toBe(0);
});
