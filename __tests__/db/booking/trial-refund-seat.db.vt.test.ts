/**
 * A captured 1:1 booking's seats carry its payment, on real Postgres, so a
 * settled refund ends them REFUNDED rather than leaving them CANCELLED:
 *  - a paid trial's capture links both seats; cancelled and refunded, both end REFUNDED;
 *  - a request-mode consultation's capture links both seats;
 *  - a webinar seat's capture links no other row on the event.
 */
import { describe, expect, it, vi } from "vitest";
import prisma from "../../../lib/prisma";
import { transitionTrial } from "../../../lib/booking/transitions";
import { softCancelTrialAppointmentInTx } from "../../../lib/trials/cancellation";
import {
  seatIntentOf,
  settleRefundSeatTx,
} from "../../../lib/payments/operations/refund-seat";
import { handlePaymentSuccess } from "../../../lib/payments/webhooks/handlers";
import { HOUR_MS, seedConsultee, seedHost, seedOneToOne } from "./harness";
import { publishEveryHour, seedPaidTrialHold } from "./harness-host";
import { seedHeldSeat, seedSeatBuyer, seedWebinar } from "./harness-seats";

vi.mock("../../../lib/payments/index", async () =>
  (
    await vi.importActual<typeof import("./harness-edges.vt")>(
      "./harness-edges.vt",
    )
  ).orderGatewayMock(),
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
vi.mock("../../../lib/email", async () =>
  (
    await vi.importActual<typeof import("../../fixtures/noop-module.vt")>(
      "../../fixtures/noop-module.vt",
    )
  ).noopModule(),
);
vi.mock("../../../lib/stream/access-revocation", async () =>
  (
    await vi.importActual<typeof import("./harness-edges.vt")>(
      "./harness-edges.vt",
    )
  ).chatRevocationMock(),
);

const seatsOf = (appointmentId: string) =>
  prisma.appointmentParticipant.findMany({
    where: { appointmentId },
    select: { userId: true, role: true, status: true, paymentId: true },
    orderBy: { role: "asc" },
  });

async function capturedTrial() {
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
  const held = await seedPaidTrialHold(
    host,
    plan.id,
    new Date(Date.now() + HOUR_MS),
  );
  expect(
    await handlePaymentSuccess(
      held.payment.paymentIntent,
      { appointmentType: "TRIAL", userId: held.buyer.userId },
      20_000,
    ),
  ).toBe("confirmed");
  return held;
}

describe("a captured 1:1 booking's seats", () => {
  it("a paid trial links both seats at capture, and cancelled then refunded they end REFUNDED", async () => {
    const { trial, payment } = await capturedTrial();
    const linked = await seatsOf(trial.appointmentId);
    expect(linked).toHaveLength(2);
    expect(linked.every((seat) => seat.paymentId === payment.id)).toBe(true);

    await prisma.$transaction(async (tx) => {
      await transitionTrial(tx, {
        where: { id: trial.id },
        to: "CANCELLED",
        fromIn: ["SCHEDULED"],
      });
      await softCancelTrialAppointmentInTx(tx, trial.appointmentId);
    });
    const refund = await prisma.refund.create({
      data: {
        paymentId: payment.id,
        amountPaise: BigInt(20_000),
        status: "SUCCEEDED",
        refundId: `rfnd_dbtier_${payment.id}`,
        paymentGateway: "RAZORPAY",
        metadata: { seatIntent: seatIntentOf({}) },
      },
    });
    const decision = await prisma.$transaction((tx) =>
      settleRefundSeatTx(tx, refund.id),
    );

    expect(decision.endsSeat).toBe(true);
    expect(
      (await seatsOf(trial.appointmentId)).map((seat) => seat.status),
    ).toEqual(["REFUNDED", "REFUNDED"]);
  });

  it("a request-mode consultation links both seats at capture", async () => {
    const host = await seedHost();
    const consultee = await seedConsultee();
    const startsAt = new Date(Math.ceil(Date.now() / HOUR_MS) * HOUR_MS);
    startsAt.setTime(startsAt.getTime() + 4 * HOUR_MS);
    const request = await seedOneToOne(
      "consultation",
      host,
      consultee,
      { startsAt, endsAt: new Date(startsAt.getTime() + HOUR_MS) },
      {
        status: "APPROVED_PENDING_PAYMENT",
        bookingSource: "REQUEST_SUBMITTED",
        isTentative: true,
        payment: {
          status: "PENDING",
          expiresAt: new Date(Date.now() + HOUR_MS),
        },
      },
    );

    expect(
      await handlePaymentSuccess(
        request.payment!.paymentIntent,
        request.captureMetadata,
        Number(request.payment!.amountPaise),
      ),
    ).toBe("confirmed");

    const seats = await seatsOf(request.appointmentId);
    expect(seats).toHaveLength(2);
    expect(seats.every((seat) => seat.paymentId === request.payment!.id)).toBe(
      true,
    );
  });

  it("a webinar seat's capture links no other row on the event", async () => {
    const webinar = await seedWebinar();
    const mine = await seedHeldSeat(webinar, {
      status: "PENDING",
      expiresAt: new Date(Date.now() + 30 * 60_000),
    });
    // A seat with no payment of its own, beside the host's row.
    const unpaid = await seedSeatBuyer();
    await prisma.appointmentParticipant.create({
      data: {
        appointmentId: webinar.appointmentId,
        userId: unpaid.userId,
        role: "LEARNER",
        status: "CONFIRMED",
      },
    });

    expect(
      await handlePaymentSuccess(
        mine.payment.paymentIntent,
        {
          appointmentType: "WEBINAR",
          userId: mine.buyer.userId,
          planId: webinar.planId,
          eventId: webinar.webinarId,
        },
        Number(mine.payment.amountPaise),
      ),
    ).toBe("confirmed");

    const others = (await seatsOf(webinar.appointmentId)).filter(
      (seat) => seat.userId !== mine.buyer.userId,
    );
    expect(others).toHaveLength(2);
    expect(others.every((seat) => seat.paymentId === null)).toBe(true);
  });
});
