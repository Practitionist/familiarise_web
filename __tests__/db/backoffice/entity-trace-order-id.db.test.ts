import { randomUUID } from "node:crypto";
import { beforeAll, expect, it } from "vitest";
import { readEntityTrace } from "../../../lib/backoffice/entity-trace";
import prisma from "../../../lib/prisma";
import { seedUser } from "../seed";

const viewer = { userId: "", role: "ADMIN", seesSystemEvents: true };
let orderId: string;
let paymentId: string;
let sideChargeId: string;
const freeIntent = `free_${randomUUID()}`;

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
  await prisma.payment.create({ data: row(freeIntent) });
});

const traceOf = (id: string) =>
  readEntityTrace({ kind: "payment", id, viewer });

it("a trace opened by the gateway order id is the trace of its payment, side charge included", async () => {
  const byOrder = await traceOf(orderId);

  expect(byOrder).not.toBeNull();
  expect(byOrder?.id).toBe(paymentId);
  expect(byOrder?.paymentIds).toEqual([paymentId, sideChargeId]);
  expect(byOrder).toEqual(await traceOf(paymentId));
});

it("takes the order prefix in any case and the rest as typed", async () => {
  const typed = orderId.slice("order_".length);

  expect((await traceOf(`ORDER_${typed}`))?.id).toBe(paymentId);
  expect(await traceOf(`order_${typed.toUpperCase()}`)).toBeNull();
});

it("an unknown order id, and a stored intent that is no gateway order, open no trace", async () => {
  expect(await traceOf(`order_dbtier_${randomUUID()}`)).toBeNull();
  expect(await traceOf(freeIntent)).toBeNull();
});

it("the trace of a payment shows that its owed refund was left to a person, and only its own", async () => {
  const other = randomUUID();
  const event = (correlationId: string, message: string) =>
    prisma.systemEvent.create({
      data: { category: "PAYMENT", severity: "WARN", message, correlationId },
    });
  await event(`refund-needs-support:${paymentId}:cancel:x`, "stuck refund");
  await event(`owed-already-held:${paymentId}:session:y`, "already held");
  await event(`orphaned-payment:${paymentId}`, "no booking");
  await event(`refund-needs-support:${other}:cancel:x`, "someone else");
  const details = (await traceOf(paymentId))?.rows.map((r) => r.detail) ?? [];
  for (const mine of ["stuck refund", "already held", "no booking"])
    expect(details).toContain(mine);
  expect(details).not.toContain("someone else");
});
