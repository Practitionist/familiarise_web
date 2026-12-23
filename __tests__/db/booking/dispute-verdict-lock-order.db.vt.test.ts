/**
 * A lost verdict on a class seat takes the seat row before the payment row, the
 * order a ban takes them in, so the two cannot deadlock on one seat. A second
 * connection holds the seat row while the verdict runs.
 */
import { expect, it } from "vitest";
import "./harness-cancel-route.vt";
import { randomUUID } from "node:crypto";
import prisma from "../../../lib/prisma";
import { seedHost } from "./harness";
import { seatClassBuyer, seedClassUnderWay } from "./harness-class-series.vt";
import { refundOnRowsEachTest } from "./harness-refunds.vt";

import { handleDisputeUpdated } from "../../../app/api/webhooks/utils";

refundOnRowsEachTest();

const CLASS = { price: 800_000, sessions: 8, delivered: 3 };

it("a lost verdict waits on a held seat row before it writes the payment row", async () => {
  const host = await seedHost();
  const cls = await seedClassUnderWay(host, CLASS);
  const seat = await seatClassBuyer(cls, CLASS);
  const dispute = await prisma.dispute.create({
    data: {
      paymentId: seat.paymentId,
      amountPaise: BigInt(CLASS.price),
      reason: "fraud",
      status: "NEEDS_RESPONSE",
      disputeId: `disp_dbtier_${randomUUID()}`,
      paymentGateway: "RAZORPAY",
    },
  });
  // A session refund already owed, which the bank's return comes off first.
  await prisma.payment.update({
    where: { id: seat.paymentId },
    data: {
      refundOwedKey: `occ:retained:pay:${seat.paymentId}`,
      refundOwedPaise: 600_000,
      refundOwedReason: "session refund",
      refundOwedAt: new Date(Date.now() - 20 * 60_000),
    },
  });

  let held!: () => void;
  const seatHeld = new Promise<void>((resolve) => (held = resolve));
  let release!: () => void;
  const released = new Promise<void>((resolve) => (release = resolve));
  // Another writer on this seat, such as a ban, holding its row.
  const holder = prisma.$transaction(
    async (tx) => {
      await tx.$queryRaw`SELECT id FROM "AppointmentParticipant" WHERE "paymentId" = ${seat.paymentId} FOR UPDATE`;
      held();
      await released;
    },
    { timeout: 30_000 },
  );
  await seatHeld;
  const verdict = handleDisputeUpdated(
    dispute.disputeId,
    "lost",
    null,
    null,
    300_000,
  );
  await new Promise((resolve) => setTimeout(resolve, 2_000));

  // While the verdict waits on the seat, it holds nothing on the payment.
  const paymentFree = prisma.$transaction(
    (tx) =>
      tx.$queryRaw`SELECT id FROM "Payment" WHERE id = ${seat.paymentId} FOR UPDATE NOWAIT`,
  );
  const outcome = await paymentFree.then(
    () => "payment row free",
    (error: unknown) =>
      error instanceof Error ? error.message : String(error),
  );
  release();
  await holder;
  await verdict;

  expect(outcome).toBe("payment row free");
  const after = await prisma.payment.findUniqueOrThrow({
    where: { id: seat.paymentId },
    select: { refundOwedPaise: true },
  });
  expect(after.refundOwedPaise).toBe(300_000);
  expect(
    await prisma.appointmentParticipant.findFirstOrThrow({
      where: { paymentId: seat.paymentId },
      select: { status: true },
    }),
  ).toEqual({ status: "CANCELLED" });
}, 60_000);
