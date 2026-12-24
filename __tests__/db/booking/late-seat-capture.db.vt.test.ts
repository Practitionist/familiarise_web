/**
 * A capture promotes a HELD seat only while checkout would still sell it to
 * this buyer: a session still ahead, enrolment open for a class, and no other
 * live booking of the buyer's at that time. A seat paid for while its hold was
 * live skips the enrolment rule. Otherwise the seat is released and the
 * capture takes the refund path. A buyer whose account was erased is never
 * seated, and an erasure that starts mid-capture waits and finds the paid seat.
 */
import { describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { Prisma } from "@prisma/client";
import prisma, { type PrismaLike } from "../../../lib/prisma";
import {
  erasureBookingBlock,
  ErasureBlockedByBookingsError,
} from "../../../lib/compliance/erasure/scrub-user";
import { confirmExistingAppointment } from "../../../lib/payments/webhooks/handlers";
import {
  gate,
  HOUR_MS,
  seedConsultee,
  seedHost,
  seedOneToOne,
  untilLockWaiter,
} from "./harness";
import {
  CLASS_UNDER_WAY,
  seedClassUnderWay,
  soldSessions,
} from "./harness-class-series.vt";
import { closeUnpaidSeatOrdersAfterAll, seedWebinar } from "./harness-seats";

const seatedOn = closeUnpaidSeatOrdersAfterAll();

/** A buyer holding an unpaid seat on a webinar that starts at `startsAt`. */
async function heldSeatOn(startsAt?: Date) {
  const webinar = await seedWebinar({ capacity: 5, startsAt });
  const buyer = await seedConsultee();
  const price = BigInt(50_000);
  const payment = await prisma.payment.create({
    data: {
      amountPaise: price,
      originalAmountPaise: price,
      paymentMethod: "CARD",
      paymentIntent: `order_dbtier_${randomUUID()}`,
      paymentGateway: "RAZORPAY",
      paymentStatus: "PENDING",
      userId: buyer.userId,
      appointmentId: webinar.appointmentId,
      isMockPayment: true,
      expiresAt: new Date(Date.now() + 10 * 60_000),
      legs: { create: [{ source: "CARD", amountPaise: price }] },
    },
  });
  const seat = await prisma.appointmentParticipant.create({
    data: {
      appointmentId: webinar.appointmentId,
      userId: buyer.userId,
      role: "LEARNER",
      status: "HELD",
      paymentId: payment.id,
    },
  });
  seatedOn.push(webinar.appointmentId);
  return { webinar, buyer, seatId: seat.id, paymentId: payment.id };
}

/** The first write of an erasure: the buyer's unique email is replaced and the account stamped erased. */
const eraseUserRow = (db: PrismaLike, userId: string) =>
  db.user.update({
    where: { id: userId },
    data: {
      email: `erased-${randomUUID()}@erased.invalid`,
      erasedAt: new Date(),
    },
  });

/** The scrub's first two steps in one transaction, pausing at `between`: the error it ended with, or null. */
const eraseThenCheck = (userId: string, between?: () => Promise<void>) =>
  prisma
    .$transaction(
      async (tx) => {
        await eraseUserRow(tx, userId);
        await between?.();
        const block = await erasureBookingBlock(tx, userId);
        if (block) throw new ErasureBlockedByBookingsError(block);
      },
      { maxWait: 10_000, timeout: 30_000 },
    )
    .then(
      () => null,
      (error: unknown) => error,
    );

/** The live bookings an erasure was refused on; anything else fails the case. */
async function refusedBlock(erasing: Promise<unknown>) {
  const refusal = await erasing;
  if (!(refusal instanceof ErasureBlockedByBookingsError)) {
    throw new Error("The erasure was not refused by its booking check");
  }
  return refusal.block;
}

const capture = (
  appointmentId: string,
  payerUserId: string,
  opts?: { paidInsideHold: boolean; paidAt?: Date },
) => {
  const paidAt = opts?.paidAt;
  return prisma.$transaction(
    (tx) =>
      confirmExistingAppointment(tx, appointmentId, payerUserId, {
        paidInsideHold: opts?.paidInsideHold,
        paidAt: paidAt && (() => paidAt),
      }),
    { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
  );
};

/** A buyer holding an unpaid seat on a class whose first three sessions have run and that allows no late join. */
async function heldSeatOnClassUnderWay() {
  const cls = await seedClassUnderWay(await seedHost(), CLASS_UNDER_WAY);
  const buyer = await seedConsultee();
  const price = BigInt(CLASS_UNDER_WAY.price);
  const payment = await prisma.payment.create({
    data: {
      amountPaise: price,
      originalAmountPaise: price,
      paymentMethod: "CARD",
      paymentIntent: `order_dbtier_${randomUUID()}`,
      paymentGateway: "RAZORPAY",
      paymentStatus: "PENDING",
      userId: buyer.userId,
      appointmentId: cls.appointmentId,
      isMockPayment: true,
      expiresAt: new Date(Date.now() + 10 * 60_000),
      legs: { create: [{ source: "CARD", amountPaise: price }] },
    },
  });
  const seat = await prisma.appointmentParticipant.create({
    data: {
      appointmentId: cls.appointmentId,
      userId: buyer.userId,
      role: "LEARNER",
      status: "HELD",
      paymentId: payment.id,
      // Checkout stores the sessions a class seat was sold; this one is sold the whole class.
      ...soldSessions(CLASS_UNDER_WAY.sessions),
    },
  });
  seatedOn.push(cls.appointmentId);
  return { cls, buyer, seatId: seat.id };
}

const seatStatus = async (seatId: string) =>
  (
    await prisma.appointmentParticipant.findUniqueOrThrow({
      where: { id: seatId },
      select: { status: true },
    })
  ).status;

/** What the late-capture report on this seat says. */
const unseatedReport = async (seatId: string) =>
  (
    await prisma.systemEvent.findFirst({
      where: { correlationId: `capture-unseated-seat:${seatId}` },
      select: { message: true },
    })
  )?.message;

describe("a capture on a HELD webinar seat", () => {
  it("confirms the seat while the session is ahead and the buyer is free", async () => {
    const { webinar, buyer, seatId } = await heldSeatOn();

    const result = await capture(webinar.appointmentId, buyer.userId);

    expect(result).toEqual({ capturedAfterTerminal: false });
    expect(await seatStatus(seatId)).toBe("CONFIRMED");
  });

  it("releases the seat and reports a late capture once the session has ended", async () => {
    const { webinar, buyer, seatId } = await heldSeatOn(
      new Date(Date.now() - 3 * HOUR_MS),
    );

    const result = await capture(webinar.appointmentId, buyer.userId);

    expect(result).toEqual({ capturedAfterTerminal: true, seatReleased: true });
    expect(await seatStatus(seatId)).toBe("CANCELLED");
    expect(await unseatedReport(seatId)).toContain("the webinar has ended");
  });

  it("after the session started, confirms a seat paid inside its hold and releases one paid after it lapsed", async () => {
    // Both sessions started ten minutes ago and run another fifty.
    const startedAt = new Date(Date.now() - 10 * 60_000);
    const honoured = await heldSeatOn(startedAt);
    const lapsed = await heldSeatOn(startedAt);

    expect(
      await capture(honoured.webinar.appointmentId, honoured.buyer.userId, {
        paidInsideHold: true,
      }),
    ).toEqual({ capturedAfterTerminal: false });
    expect(await seatStatus(honoured.seatId)).toBe("CONFIRMED");

    expect(
      await capture(lapsed.webinar.appointmentId, lapsed.buyer.userId, {
        paidInsideHold: false,
      }),
    ).toEqual({ capturedAfterTerminal: true, seatReleased: true });
    expect(await seatStatus(lapsed.seatId)).toBe("CANCELLED");
    expect(await unseatedReport(lapsed.seatId)).toContain(
      "the webinar has started",
    );
  });

  it("judges a lapsed hold's capture after the start by when the gateway took the money, not when it was processed", async () => {
    // Both sessions started ten minutes ago; both holds had lapsed when the money was taken.
    const startedAt = new Date(Date.now() - 10 * 60_000);
    const paidBefore = await heldSeatOn(startedAt);
    const paidAfter = await heldSeatOn(startedAt);

    expect(
      await capture(paidBefore.webinar.appointmentId, paidBefore.buyer.userId, {
        paidInsideHold: false,
        paidAt: new Date(startedAt.getTime() - 60_000),
      }),
    ).toEqual({ capturedAfterTerminal: false });
    expect(await seatStatus(paidBefore.seatId)).toBe("CONFIRMED");

    expect(
      await capture(paidAfter.webinar.appointmentId, paidAfter.buyer.userId, {
        paidInsideHold: false,
        paidAt: new Date(startedAt.getTime() + 60_000),
      }),
    ).toEqual({ capturedAfterTerminal: true, seatReleased: true });
    expect(await seatStatus(paidAfter.seatId)).toBe("CANCELLED");
  });

  it("releases the seat when the buyer holds a confirmed session at that time", async () => {
    const { webinar, buyer, seatId } = await heldSeatOn();
    await seedOneToOne(
      "consultation",
      await seedHost(),
      buyer,
      { startsAt: webinar.startsAt, endsAt: webinar.endsAt },
      { status: "APPROVED", isTentative: false },
    );

    const result = await capture(webinar.appointmentId, buyer.userId);

    expect(result).toEqual({ capturedAfterTerminal: true, seatReleased: true });
    expect(await seatStatus(seatId)).toBe("CANCELLED");
  });

  it("leaves a seat that is already CONFIRMED alone after the session has ended", async () => {
    const { webinar, buyer, seatId } = await heldSeatOn(
      new Date(Date.now() - 3 * HOUR_MS),
    );
    await prisma.appointmentParticipant.update({
      where: { id: seatId },
      data: { status: "CONFIRMED" },
    });

    const result = await capture(webinar.appointmentId, buyer.userId);

    expect(result).toEqual({ capturedAfterTerminal: false });
    expect(await seatStatus(seatId)).toBe("CONFIRMED");
  });
});

describe("a capture on a HELD class seat after enrolment has closed", () => {
  it("releases the seat when the processing time decides", async () => {
    const { cls, buyer, seatId } = await heldSeatOnClassUnderWay();

    const result = await capture(cls.appointmentId, buyer.userId);

    expect(result).toEqual({ capturedAfterTerminal: true, seatReleased: true });
    expect(await seatStatus(seatId)).toBe("CANCELLED");
  });

  it("confirms the seat when the gateway took the money while the hold was live", async () => {
    const { cls, buyer, seatId } = await heldSeatOnClassUnderWay();

    const result = await capture(cls.appointmentId, buyer.userId, {
      paidInsideHold: true,
    });

    expect(result).toEqual({ capturedAfterTerminal: false });
    expect(await seatStatus(seatId)).toBe("CONFIRMED");
  });

  it("still releases a seat paid inside its hold once every session is over", async () => {
    const { cls, buyer, seatId } = await heldSeatOnClassUnderWay();
    // Every session moves into the past, each to its own hour: one host's sessions may not overlap.
    const sessions = await prisma.appointmentOccurrence.findMany({
      where: { appointmentId: cls.appointmentId },
      select: { id: true },
      orderBy: { startsAt: "asc" },
    });
    const firstStart = Date.now() - 30 * 24 * HOUR_MS;
    for (const [i, session] of sessions.entries()) {
      const startsAt = new Date(firstStart + i * 2 * HOUR_MS);
      await prisma.appointmentOccurrence.update({
        where: { id: session.id },
        data: { startsAt, endsAt: new Date(startsAt.getTime() + HOUR_MS) },
      });
    }

    const result = await capture(cls.appointmentId, buyer.userId, {
      paidInsideHold: true,
    });

    expect(result).toEqual({ capturedAfterTerminal: true, seatReleased: true });
    expect(await seatStatus(seatId)).toBe("CANCELLED");
  });

  it("still releases a seat paid inside its hold when the buyer is busy at a remaining session", async () => {
    const { cls, buyer, seatId } = await heldSeatOnClassUnderWay();
    const next = await prisma.appointmentOccurrence.findFirstOrThrow({
      where: { appointmentId: cls.appointmentId, startsAt: { gt: new Date() } },
      orderBy: { startsAt: "asc" },
    });
    await seedOneToOne(
      "consultation",
      await seedHost(),
      buyer,
      { startsAt: next.startsAt, endsAt: next.endsAt },
      { status: "APPROVED", isTentative: false },
    );

    const result = await capture(cls.appointmentId, buyer.userId, {
      paidInsideHold: true,
    });

    expect(result).toEqual({ capturedAfterTerminal: true, seatReleased: true });
    expect(await seatStatus(seatId)).toBe("CANCELLED");
  });
});

describe("a capture on a HELD seat and the buyer's erasure", () => {
  it("releases the seat when the buyer was erased before the capture landed", async () => {
    const { webinar, buyer, seatId } = await heldSeatOn();
    await eraseUserRow(prisma, buyer.userId);

    const result = await capture(webinar.appointmentId, buyer.userId);

    expect(result).toEqual({ capturedAfterTerminal: true, seatReleased: true });
    expect(await seatStatus(seatId)).toBe("CANCELLED");
    expect(await unseatedReport(seatId)).toContain("account has been erased");
  });

  it("an erasure that starts while the capture is confirming waits for it, finds the paid seat and erases nothing", async () => {
    const { webinar, buyer, seatId, paymentId } = await heldSeatOn();
    const confirmed = gate();

    // The capture's commit: the seat is confirmed and its payment settles together.
    const capturing = prisma.$transaction(
      async (tx) => {
        const result = await confirmExistingAppointment(
          tx,
          webinar.appointmentId,
          buyer.userId,
        );
        await tx.payment.update({
          where: { id: paymentId },
          data: { paymentStatus: "SUCCEEDED" },
        });
        await confirmed.park();
        return result;
      },
      {
        isolationLevel: Prisma.TransactionIsolationLevel.Serializable,
        maxWait: 10_000,
        timeout: 30_000,
      },
    );
    await confirmed.arrived;

    // The scrub's first two steps: write the user's row, then ask what is live.
    const erasing = eraseThenCheck(buyer.userId);
    await untilLockWaiter();
    confirmed.open();

    expect(await capturing).toEqual({ capturedAfterTerminal: false });
    expect(await refusedBlock(erasing)).toMatchObject({
      kind: "held",
      held: { activeEventSeats: 1, openSeatOrders: 0 },
    });
    expect(await seatStatus(seatId)).toBe("CONFIRMED");
    const user = await prisma.user.findUniqueOrThrow({
      where: { id: buyer.userId },
      select: { erasedAt: true },
    });
    expect(user.erasedAt).toBeNull();
  });

  it("a capture that lands while an erasure is checking waits; the erasure refuses on the open seat order and the seat is confirmed", async () => {
    const { webinar, buyer, seatId } = await heldSeatOn();
    const written = gate();

    // The scrub has written the user's row and is about to ask what is live.
    const erasing = eraseThenCheck(buyer.userId, () => written.park());
    await written.arrived;
    const capturing = capture(webinar.appointmentId, buyer.userId);
    await untilLockWaiter();
    written.open();

    expect(await refusedBlock(erasing)).toMatchObject({
      kind: "held",
      held: { openSeatOrders: 1 },
    });
    expect(await capturing).toEqual({ capturedAfterTerminal: false });
    expect(await seatStatus(seatId)).toBe("CONFIRMED");
  });

  it("an erasure once the seat's payment window has passed goes ahead, and a capture paid inside that window then releases the seat", async () => {
    const { webinar, buyer, seatId, paymentId } = await heldSeatOn();
    await prisma.payment.update({
      where: { id: paymentId },
      data: { expiresAt: new Date(Date.now() - 60_000) },
    });

    expect(await erasureBookingBlock(prisma, buyer.userId)).toBeNull();
    await eraseUserRow(prisma, buyer.userId);
    const result = await capture(webinar.appointmentId, buyer.userId, {
      paidInsideHold: true,
    });

    expect(result).toEqual({ capturedAfterTerminal: true, seatReleased: true });
    expect(await seatStatus(seatId)).toBe("CANCELLED");
  });
});
