/** A buyer releasing or completing their own open checkout order, on real Postgres. */
import { describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { NextRequest } from "next/server";

import {
  DELETE,
  PATCH,
} from "../../../app/api/checkout/pending/[paymentId]/route";
import prisma from "../../../lib/prisma";
import {
  futureAt,
  HOUR_MS,
  seedLearner,
  seedHost,
  seedOneToOne,
} from "../booking/harness";
import { seedWebinar } from "../booking/harness-seats";
import { signedIn } from "../harness-signed-in";

vi.mock("../../../lib/rate-limit", async () =>
  (
    await vi.importActual<typeof import("../booking/harness-session")>(
      "../booking/harness-session",
    )
  ).rateLimitOff(),
);
vi.mock("../../../lib/auth-server", async () =>
  (
    await vi.importActual<typeof import("../harness-signed-in")>(
      "../harness-signed-in",
    )
  ).authServerMock(),
);
vi.mock("../../../lib/novu/stage-then-attempt", async () =>
  (
    await vi.importActual<typeof import("../booking/harness-edges")>(
      "../booking/harness-edges",
    )
  ).noFlushMock(),
);

const PRICE = 100_000;
const CREDIT = 30_000;

const signIn = (userId: string) => {
  signedIn.current = { id: userId, role: "USER" };
};

const release = (paymentId: string) =>
  DELETE(new NextRequest("http://localhost/x", { method: "DELETE" }), {
    params: Promise.resolve({ paymentId }),
  });

const declareState = (paymentId: string, consumerStateCode: string) =>
  PATCH(
    new NextRequest("http://localhost/x", {
      method: "PATCH",
      body: JSON.stringify({ consumerStateCode }),
    }),
    { params: Promise.resolve({ paymentId }) },
  );

/** A tentative 1:1 hold with a PENDING order that used a referral credit and a discount code. */
async function seedHeldCheckout(
  status: "PENDING" | "APPROVED" = "PENDING",
  paymentStatus: "PENDING" | "SUCCEEDED" = "PENDING",
) {
  const host = await seedHost();
  const buyer = await seedLearner();
  const startsAt = futureAt(5, 9);
  const booking = await seedOneToOne(
    "consultation",
    host,
    buyer,
    { startsAt, endsAt: new Date(startsAt.getTime() + HOUR_MS) },
    {
      status,
      isTentative: true,
      payment: { status: paymentStatus, amount: PRICE },
    },
  );
  const paymentId = booking.payment?.id ?? "";
  const credit = await prisma.referralCredit.create({
    data: {
      userId: buyer.userId,
      amountPaise: BigInt(CREDIT),
      usedAmountPaise: BigInt(CREDIT),
      remainingAmountPaise: BigInt(0),
      source: "MANUAL",
      usages: {
        create: {
          paymentId,
          amountPaise: BigInt(CREDIT),
          originalAmountPaise: BigInt(CREDIT),
        },
      },
    },
  });
  const code = await prisma.discountCode.create({
    data: {
      code: `DB-${randomUUID()}`,
      description: "database tier",
      discountType: "FIXED_AMOUNT",
      amountPaise: BigInt(1_000),
      currentUses: 2,
    },
  });
  await prisma.payment.update({
    where: { id: paymentId },
    data: { discountCodeId: code.id },
  });
  return { buyer, booking, paymentId, creditId: credit.id, codeId: code.id };
}
type Held = Awaited<ReturnType<typeof seedHeldCheckout>>;

async function stateOf({ booking, paymentId, creditId, codeId }: Held) {
  const [payment, occurrence, consultation, seats, credit, code] =
    await Promise.all([
      prisma.payment.findUniqueOrThrow({ where: { id: paymentId } }),
      prisma.appointmentOccurrence.findUniqueOrThrow({
        where: { id: booking.occurrenceId },
      }),
      prisma.consultation.findUniqueOrThrow({
        where: { id: booking.consultationId ?? "" },
      }),
      prisma.appointmentParticipant.findMany({
        where: { appointmentId: booking.appointmentId },
        select: { status: true },
      }),
      prisma.referralCredit.findUniqueOrThrow({
        where: { id: creditId },
        include: { usages: true },
      }),
      prisma.discountCode.findUniqueOrThrow({ where: { id: codeId } }),
    ]);
  return {
    payment: payment.paymentStatus,
    occurrence: occurrence.completionStatus,
    released: occurrence.deletedAt !== null,
    consultation: consultation.status,
    seats: seats.map((s) => s.status),
    creditRemaining: credit.remainingAmountPaise,
    creditUsages: credit.usages.length,
    codeUses: code.currentUses,
  };
}

const RELEASED = {
  payment: "EXPIRED",
  occurrence: "CANCELLED",
  released: true,
  consultation: "CANCELLED",
  seats: ["CANCELLED", "CANCELLED"],
  creditRemaining: CREDIT,
  creditUsages: 0,
  codeUses: 1,
};

const held = (parent: string, payment: string) => ({
  payment,
  occurrence: "SCHEDULED",
  released: false,
  consultation: parent,
  seats: ["HELD", "HELD"],
  creditRemaining: 0,
  creditUsages: 1,
  codeUses: 2,
});

describe("releasing a pending checkout", () => {
  it("frees the hold and returns the credit and the discount use once, however often it is asked", async () => {
    const h = await seedHeldCheckout();
    signIn(h.buyer.userId);

    const responses = await Promise.all([
      release(h.paymentId),
      release(h.paymentId),
    ]);

    expect(responses.map((r) => r.status).sort()).toEqual([200, 409]);
    expect(await stateOf(h)).toEqual(RELEASED);
    expect((await release(h.paymentId)).status).toBe(409);
    expect(await stateOf(h)).toEqual(RELEASED);
  });

  it("changes nothing for a stranger, a paid order or an already approved booking", async () => {
    const h = await seedHeldCheckout();
    signIn((await seedLearner()).userId);
    expect((await release(h.paymentId)).status).toBe(404);
    expect(await stateOf(h)).toEqual(held("PENDING", "PENDING"));

    const paid = await seedHeldCheckout("PENDING", "SUCCEEDED");
    signIn(paid.buyer.userId);
    expect((await release(paid.paymentId)).status).toBe(409);
    expect(await stateOf(paid)).toEqual(held("PENDING", "SUCCEEDED"));

    // The approved booking refuses after the payment was claimed, so all of it rolls back.
    const approved = await seedHeldCheckout("APPROVED");
    signIn(approved.buyer.userId);
    expect((await release(approved.paymentId)).status).toBe(409);
    expect(await stateOf(approved)).toEqual(held("APPROVED", "PENDING"));
  });

  it("releases only the buyer's own webinar seat and keeps the session for everyone else", async () => {
    const webinar = await seedWebinar();
    const [buyer, other] = [await seedLearner(), await seedLearner()];
    for (const [userId, status] of [
      [buyer.userId, "HELD"],
      [other.userId, "CONFIRMED"],
    ] as const) {
      await prisma.appointmentParticipant.create({
        data: {
          appointmentId: webinar.appointmentId,
          userId,
          role: "LEARNER",
          status,
        },
      });
    }
    const payment = await prisma.payment.create({
      data: {
        amountPaise: BigInt(PRICE),
        originalAmountPaise: BigInt(PRICE),
        paymentMethod: "CARD",
        paymentIntent: `order_dbtier_${randomUUID()}`,
        paymentGateway: "RAZORPAY",
        paymentStatus: "PENDING",
        userId: buyer.userId,
        appointmentId: webinar.appointmentId,
        isMockPayment: true,
        legs: { create: [{ source: "CARD", amountPaise: BigInt(PRICE) }] },
      },
    });
    signIn(buyer.userId);

    const res = await release(payment.id);

    expect(await res.json()).toEqual({ success: true, slotsReleased: 1 });
    const seats = await prisma.appointmentParticipant.findMany({
      where: { appointmentId: webinar.appointmentId, role: "LEARNER" },
      select: { userId: true, status: true },
    });
    expect(seats).toHaveLength(2);
    expect(seats).toContainEqual({ userId: buyer.userId, status: "CANCELLED" });
    expect(seats).toContainEqual({ userId: other.userId, status: "CONFIRMED" });
    expect(
      await prisma.appointmentOccurrence.count({
        where: { appointmentId: webinar.appointmentId, deletedAt: null },
      }),
    ).toBe(1);
  });
});

describe("declaring the buyer's state on a pending order", () => {
  const states = async (h: Held) => ({
    order: (
      await prisma.payment.findUniqueOrThrow({ where: { id: h.paymentId } })
    ).consumerStateCode,
    profile: (
      await prisma.learnerProfile.findUniqueOrThrow({
        where: { userId: h.buyer.userId },
      })
    ).billingStateCode,
  });

  it("keeps the order and the profile on the one state that wins two concurrent calls", async () => {
    const h = await seedHeldCheckout();
    signIn(h.buyer.userId);

    const responses = await Promise.all([
      declareState(h.paymentId, "29"),
      declareState(h.paymentId, "27"),
    ]);

    expect(responses.map((r) => r.status)).toEqual([200, 200]);
    const after = await states(h);
    expect(["29", "27"]).toContain(after.order);
    expect(after.profile).toBe(after.order);
  });

  it("writes nothing for a stranger or on a paid order", async () => {
    const h = await seedHeldCheckout();
    signIn((await seedLearner()).userId);
    expect((await declareState(h.paymentId, "29")).status).toBe(404);
    expect(await states(h)).toEqual({ order: null, profile: null });

    const paid = await seedHeldCheckout("PENDING", "SUCCEEDED");
    signIn(paid.buyer.userId);
    await declareState(paid.paymentId, "29");
    expect(await states(paid)).toEqual({ order: null, profile: null });
  });
});
