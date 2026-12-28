/**
 * A refund that returned everything paid ends the 1:1 booking, mentorship or trial in the transaction that settles it:
 *  - a consultation is cancelled, its time freed, the learner waiting for that time and the expert told, with no strike;
 *  - a pending refund changes nothing until the bank confirms it, and neither does a partial one;
 *  - a mentorship keeps its past session;
 *  - goodwill of the whole price ends it too, and leaves the expert nothing for a session never held;
 *  - a paid trial is cancelled, which frees the learner to book that expert's trial again;
 *  - returning the credit that paid for a booking ends it too, through the real credit door.
 */
import { randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import type { RefundStatus } from "@prisma/client";
import prisma from "../../../lib/prisma";
import {
  seatIntentOf,
  settleRefundSeatTx,
} from "../../../lib/payments/operations/refund-seat";
import {
  futureAt,
  HOUR_MS,
  seedApprovedPlan,
  seedHost,
  seedLearner,
  seedOneToOne,
} from "./harness";
import { bellRows, emailRows } from "./harness-email-commit";
import { seedWaiter } from "./harness-waiters";
import { publishEveryHour, seedPaidTrialHold } from "./harness-host";
import { handlePaymentSuccess } from "../../../lib/payments/webhooks/handlers";

vi.mock("../../../lib/payments/index", async () =>
  (
    await vi.importActual<typeof import("./harness-edges")>("./harness-edges")
  ).orderGatewayMock(),
);
vi.mock("../../../lib/novu/stage-then-attempt", async () =>
  (
    await vi.importActual<typeof import("./harness-edges")>("./harness-edges")
  ).noFlushMock(),
);
vi.mock("../../../lib/email/render", async () =>
  (
    await vi.importActual<typeof import("./harness-edges")>("./harness-edges")
  ).renderedEmailMock(),
);

const { refundBookingPayment } = await vi.importActual<
  typeof import("../../../lib/payments/operations/booking-refund")
>("../../../lib/payments/operations/booking-refund");

const PRICE = 100_000;

async function paidConsultation() {
  const host = await seedHost();
  const learner = await seedLearner();
  const startsAt = futureAt(5, 10);
  const window = { startsAt, endsAt: new Date(startsAt.getTime() + HOUR_MS) };
  const booking = await seedOneToOne("consultation", host, learner, window, {
    status: "APPROVED",
    isTentative: false,
    payment: { status: "SUCCEEDED", amount: PRICE },
  });
  return { ...booking, host, learner, window, payment: booking.payment! };
}

/** A refund the app asked for, as its reservation wrote it. */
const refundOf = (
  paymentId: string,
  amountPaise: number,
  status: RefundStatus = "SUCCEEDED",
  purpose?: "GOODWILL",
) =>
  prisma.refund.create({
    data: {
      purpose,
      paymentId,
      amountPaise: BigInt(amountPaise),
      status,
      refundId: `rfnd_dbtier_${randomUUID()}`,
      paymentGateway: "RAZORPAY",
      metadata: {
        source: "app",
        seatIntent: seatIntentOf({ keepSeatIfPartial: true }),
      },
    },
  });

const settle = (refundId: string) =>
  prisma.$transaction((tx) => settleRefundSeatTx(tx, refundId), {
    isolationLevel: "Serializable",
    timeout: 15_000,
  });

const consultationStatus = async (id: string | null) =>
  (await prisma.consultation.findUniqueOrThrow({ where: { id: id! } })).status;
const mentorshipStatus = async (id: string) =>
  (await prisma.mentorship.findUniqueOrThrow({ where: { id } })).status;
const session = (id: string) =>
  prisma.appointmentOccurrence.findUniqueOrThrow({
    where: { id },
    select: { completionStatus: true, deletedAt: true },
  });

/** What the expert still earns of a payment, in paise. */
async function keptOf(paymentId: string) {
  const { _sum } = await prisma.expertEarnings.aggregate({
    where: { paymentId },
    _sum: { expertSharePaise: true, refundedSharePaise: true },
  });
  return Number(_sum.expertSharePaise) - Number(_sum.refundedSharePaise);
}

const ENDED = { completionStatus: "CANCELLED", deletedAt: expect.any(Date) };
const LIVE = { completionStatus: "SCHEDULED", deletedAt: null };

describe("a consultation refunded in full", () => {
  it("ends once the bank confirms, frees the time for the learner waiting, and tells the expert without a strike", async () => {
    const booking = await paidConsultation();
    const waiter = await seedWaiter(
      booking.host.expertProfileId,
      booking.window,
    );
    const refund = await refundOf(booking.payment.id, PRICE, "PENDING");

    await settle(refund.id);
    expect(await consultationStatus(booking.consultationId)).toBe("APPROVED");
    expect(await session(booking.occurrenceId)).toEqual(LIVE);

    await prisma.refund.update({
      where: { id: refund.id },
      data: { status: "SUCCEEDED" },
    });
    await settle(refund.id);

    expect(await consultationStatus(booking.consultationId)).toBe("CANCELLED");
    expect(await session(booking.occurrenceId)).toEqual(ENDED);
    expect(await waiter()).toBe("NOTIFIED");
    const expertBells = bellRows("appointment-cancelled", [
      booking.host.userId,
    ]);
    expect(await expertBells()).toBe(1);
    expect(
      await emailRows(
        "APPOINTMENT_CANCELLED",
        `appointment:${booking.appointmentId}`,
      ),
    ).toEqual([[booking.host.userId, "APPOINTMENTS"]]);
    expect(
      await prisma.systemEvent.count({
        where: {
          context: { path: ["appointmentId"], equals: booking.appointmentId },
        },
      }),
    ).toBe(0);

    // The bank's webhook and our own call may both settle it: the second changes and tells nothing.
    await settle(refund.id);
    expect(await expertBells()).toBe(1);
  });

  it("stays on while a part of the price is still with us", async () => {
    const booking = await paidConsultation();
    await settle((await refundOf(booking.payment.id, PRICE - 1)).id);

    expect(await consultationStatus(booking.consultationId)).toBe("APPROVED");
    expect(await session(booking.occurrenceId)).toEqual(LIVE);
  });

  it("stays on when a refund from before this rule is replayed", async () => {
    const booking = await paidConsultation();
    const old = await refundOf(booking.payment.id, PRICE);
    await prisma.refund.update({
      where: { id: old.id },
      data: { metadata: { source: "app" } },
    });
    const decision = await prisma.$transaction(
      (tx) =>
        settleRefundSeatTx(tx, old.id, { fallbackIntent: seatIntentOf({}) }),
      { isolationLevel: "Serializable", timeout: 15_000 },
    );

    expect(decision.endsSeat).toBe(true);
    expect(await consultationStatus(booking.consultationId)).toBe("APPROVED");
    expect(await session(booking.occurrenceId)).toEqual(LIVE);
  });

  it("ends through the credit door when credit paid for it", async () => {
    const booking = await paidConsultation();
    const payment = await prisma.payment.create({
      data: {
        amountPaise: BigInt(0),
        originalAmountPaise: BigInt(PRICE),
        paymentMethod: "NONE",
        paymentIntent: `free_dbtier_${randomUUID()}`,
        paymentGateway: "RAZORPAY",
        paymentStatus: "SUCCEEDED",
        userId: booking.learner.userId,
        isMockPayment: true,
      },
    });
    // The seeded card payment leaves the booking, so credit is all that paid for it.
    await prisma.payment.update({
      where: { id: booking.payment.id },
      data: { appointmentId: null },
    });
    await prisma.payment.update({
      where: { id: payment.id },
      data: { appointmentId: booking.appointmentId },
    });
    const credit = await prisma.referralCredit.create({
      data: {
        userId: booking.learner.userId,
        amountPaise: BigInt(PRICE),
        usedAmountPaise: BigInt(PRICE),
        remainingAmountPaise: BigInt(0),
        source: "REFEREE_BONUS",
        state: "VESTED",
        vestedAt: new Date(),
        idempotencyKey: `dbtier-credit:${randomUUID()}`,
      },
    });
    await prisma.referralCreditUsage.create({
      data: {
        creditId: credit.id,
        paymentId: payment.id,
        amountPaise: BigInt(PRICE),
        originalAmountPaise: BigInt(PRICE),
      },
    });

    await refundBookingPayment({
      paymentId: payment.id,
      reason: "ops refund: the learner asked",
      dedupeKey: `ops:${randomUUID()}`,
    });

    expect(await consultationStatus(booking.consultationId)).toBe("CANCELLED");
    expect(await session(booking.occurrenceId)).toEqual(ENDED);
  });

  it("by goodwill of the whole price: it ends, and the expert keeps nothing of a session never held", async () => {
    const booking = await paidConsultation();
    await prisma.expertEarnings.create({
      data: {
        expertProfileId: booking.host.expertProfileId,
        paymentId: booking.payment.id,
        grossAmountPaise: BigInt(PRICE),
        platformFeePaise: BigInt(20_000),
        expertSharePaise: BigInt(80_000),
        status: "PENDING",
      },
    });
    const half = await refundOf(
      booking.payment.id,
      PRICE / 2,
      "SUCCEEDED",
      "GOODWILL",
    );
    await settle(half.id);
    expect(await consultationStatus(booking.consultationId)).toBe("APPROVED");
    expect(await keptOf(booking.payment.id)).toBe(80_000);

    const rest = await refundOf(
      booking.payment.id,
      PRICE / 2,
      "SUCCEEDED",
      "GOODWILL",
    );
    await settle(rest.id);
    await settle(rest.id);

    expect(await consultationStatus(booking.consultationId)).toBe("CANCELLED");
    expect(await session(booking.occurrenceId)).toEqual(ENDED);
    expect(await keptOf(booking.payment.id)).toBe(0);
  });
});

describe("a mentorship refunded in full", () => {
  it("ends, keeping the session that already happened", async () => {
    const plan = await seedApprovedPlan(new Date(Date.now() - 48 * HOUR_MS));
    const past = await plan.session(1, new Date(Date.now() - 24 * HOUR_MS));
    const next = await plan.session(2, futureAt(5, 10));
    await settle((await refundOf(plan.paymentId, 400_000)).id);

    expect(await mentorshipStatus(plan.mentorshipId)).toBe("CANCELLED");
    expect(await session(past.id)).toEqual(LIVE);
    expect(await session(next.id)).toEqual(ENDED);
  });
});

it.each([undefined, "GOODWILL" as const])(
  "a paid trial refunded in full is cancelled and its session released (purpose: %s)",
  async (purpose) => {
    const host = await seedHost();
    await publishEveryHour(host);
    const plan = await prisma.mentorshipPlan.create({
      data: {
        title: "Refunded trial plan",
        pricePaise: BigInt(400_000),
        expertProfileId: host.expertProfileId,
        trialEnabled: true,
        trialDurationMinutes: 30,
        trialPricePaise: BigInt(20_000),
      },
    });
    const { trial, payment, buyer } = await seedPaidTrialHold(
      host,
      plan.id,
      new Date(Date.now() + HOUR_MS),
    );
    expect(
      await handlePaymentSuccess(
        payment.paymentIntent,
        { appointmentType: "TRIAL", userId: buyer.userId },
        20_000,
      ),
    ).toBe("confirmed");

    const decision = await settle(
      (await refundOf(payment.id, 20_000, "SUCCEEDED", purpose)).id,
    );

    expect(decision).toMatchObject({ endsSeat: true, bookingOver: true });
    expect(
      (await prisma.trial.findUniqueOrThrow({ where: { id: trial.id } }))
        .status,
    ).toBe("CANCELLED");
    expect(
      await prisma.appointmentOccurrence.count({
        where: { appointmentId: trial.appointmentId, deletedAt: null },
      }),
    ).toBe(0);
    if (purpose) expect(await keptOf(payment.id)).toBe(0);
  },
);
