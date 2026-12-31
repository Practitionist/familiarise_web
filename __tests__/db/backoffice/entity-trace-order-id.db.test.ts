import { randomUUID } from "node:crypto";
import { beforeAll, expect, it } from "vitest";
import { readEntityTrace } from "../../../lib/backoffice/entity-trace";
import prisma from "../../../lib/prisma";
import { seedUser } from "../seed";

const viewer = { userId: "", role: "ADMIN", seesSystemEvents: true };
let orderId: string;
let paymentId: string;
let sideChargeId: string;

beforeAll(async () => {
  const { userId } = await seedUser();
  viewer.userId = userId;
  const row = (paymentIntent: string, parentPaymentId?: string) => ({
    amountPaise: BigInt(50_000),
    originalAmountPaise: BigInt(50_000),
    paymentMethod: "CARD" as const,
    paymentIntent,
    paymentGateway: "RAZORPAY" as const,
    paymentStatus: "SUCCEEDED" as const,
    userId,
    parentPaymentId,
    isMockPayment: true,
    legs: {
      create: [{ source: "CARD" as const, amountPaise: BigInt(50_000) }],
    },
  });
  orderId = `order_dbtier_${randomUUID()}`;
  ({ id: paymentId } = await prisma.payment.create({
    data: row(orderId),
    select: { id: true },
  }));
  ({ id: sideChargeId } = await prisma.payment.create({
    data: row(`order_dbtier_${randomUUID()}`, paymentId),
    select: { id: true },
  }));
});

it("a trace opened by the gateway order id is the trace of its payment, side charge included", async () => {
  const byOrder = await readEntityTrace({
    kind: "payment",
    id: orderId,
    viewer,
  });
  const byId = await readEntityTrace({
    kind: "payment",
    id: paymentId,
    viewer,
  });

  expect(byOrder).not.toBeNull();
  expect(byOrder?.id).toBe(paymentId);
  expect(byOrder?.paymentIds).toEqual([paymentId, sideChargeId]);
  expect(byOrder).toEqual(byId);
});

it("an order id no payment names opens no trace", async () => {
  expect(
    await readEntityTrace({
      kind: "payment",
      id: `order_dbtier_${randomUUID()}`,
      viewer,
    }),
  ).toBeNull();
});
