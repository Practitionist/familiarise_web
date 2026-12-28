/**
 * A learner books a 1:1 over a class or webinar seat they hold, on real
 * Postgres: refused until they confirm it, and once they did, their payment
 * confirms the session instead of being refunded over their own seat.
 */
import { randomUUID } from "node:crypto";
import { expect, it, vi } from "vitest";
import prisma from "../../../lib/prisma";
import { futureAt, HOUR_MS, seedHost, seedOneToOne } from "./harness";
import {
  consultationCheckout,
  publishEveryHour,
  seedBuyer,
  seedConsultationPlan,
} from "./harness-host";
import { seedWebinar } from "./harness-seats";

vi.mock("../../../lib/payments/index", async () =>
  (
    await vi.importActual<typeof import("./harness-edges")>("./harness-edges")
  ).orderGatewayMock(),
);
vi.mock("../../../lib/compliance/dpdp", async () =>
  (
    await vi.importActual<typeof import("./harness-edges")>("./harness-edges")
  ).consentGrantedMock(),
);
vi.mock("../../../lib/novu", async () =>
  (
    await vi.importActual<typeof import("../../fixtures/noop-module")>(
      "../../fixtures/noop-module",
    )
  ).noopModule(),
);

import { SEAT_CLASH_CONFIRMED_REASON } from "../../../lib/booking/seat-clash";
import { handleCheckout } from "../../../lib/payments/checkout";
import { confirmExistingAppointment } from "../../../lib/payments/webhooks/handlers";
import { bookTrialInTx } from "../../../lib/trials/book-trial";

const STARTS_AT = futureAt(6, 9);

/** A confirmed webinar seat of this user at `STARTS_AT`. */
async function seedSeat(userId: string) {
  const webinar = await seedWebinar({ capacity: 5, startsAt: STARTS_AT });
  await prisma.appointmentParticipant.create({
    data: {
      appointmentId: webinar.appointmentId,
      userId,
      role: "LEARNER",
      status: "CONFIRMED",
    },
  });
}

/** A buyer with that seat, and another expert open then. */
async function seedSeatAndExpert() {
  const buyer = await seedBuyer();
  await seedSeat(buyer.userId);
  const host = await seedHost();
  await publishEveryHour(host);
  return { buyer, host };
}

const confirm = (appointmentId: string, userId: string) =>
  prisma.$transaction((tx) =>
    confirmExistingAppointment(tx, appointmentId, userId),
  );

it("a consultation: asked first, then held, and the payment confirms it", async () => {
  const { buyer, host } = await seedSeatAndExpert();
  const plan = await seedConsultationPlan(host, "Over a seat");
  const order = () =>
    consultationCheckout(plan.id, STARTS_AT, `seat-${randomUUID()}`);

  await expect(handleCheckout(order(), buyer.userId)).rejects.toMatchObject({
    code: "SEAT_CLASH_UNCONFIRMED",
  });
  await handleCheckout({ ...order(), acceptSeatClash: true }, buyer.userId);

  const booked = await prisma.appointment.findFirstOrThrow({
    where: { consultation: { consultationPlanId: plan.id } },
    select: { id: true },
  });
  const result = await confirm(booked.id, buyer.userId);
  expect(result.doubleBookingBlocked).toBeUndefined();
  await expect(
    prisma.appointmentOccurrence.findFirstOrThrow({
      where: { appointmentId: booked.id },
      select: { isTentative: true },
    }),
  ).resolves.toEqual({ isTentative: false });
});

it("an open order reused after the learner took the seat keeps their confirmation, once", async () => {
  const buyer = await seedBuyer();
  const host = await seedHost();
  await publishEveryHour(host);
  const plan = await seedConsultationPlan(host, "Reused over a seat");
  const pay = (acceptSeatClash?: boolean) =>
    handleCheckout(
      {
        ...consultationCheckout(plan.id, STARTS_AT, `seat-${randomUUID()}`),
        acceptSeatClash,
      },
      buyer.userId,
    );
  const first = await pay();
  await seedSeat(buyer.userId);

  await expect(pay(true)).resolves.toMatchObject({
    reused: true,
    paymentId: first.paymentId,
  });
  await pay(true);

  const booked = await prisma.appointment.findFirstOrThrow({
    where: { consultation: { consultationPlanId: plan.id } },
    select: { id: true },
  });
  await expect(
    prisma.bookingStatusHistory.count({
      where: { appointmentId: booked.id, reason: SEAT_CLASH_CONFIRMED_REASON },
    }),
  ).resolves.toBe(1);
  const result = await confirm(booked.id, buyer.userId);
  expect(result.doubleBookingBlocked).toBeUndefined();
});

it("a held 1:1 nobody confirmed over the seat is still not double-booked", async () => {
  const { buyer, host } = await seedSeatAndExpert();
  const held = await seedOneToOne(
    "consultation",
    host,
    buyer,
    {
      startsAt: STARTS_AT,
      endsAt: new Date(STARTS_AT.getTime() + HOUR_MS),
    },
    { status: "APPROVED_PENDING_PAYMENT", isTentative: true },
  );
  await expect(
    confirm(held.appointmentId, buyer.userId),
  ).resolves.toMatchObject({ doubleBookingBlocked: true });
});

it("a free trial: asked first, then booked", async () => {
  const { buyer, host } = await seedSeatAndExpert();
  const plan = await prisma.mentorshipPlan.create({
    data: {
      title: "Trial over a seat",
      pricePaise: BigInt(400_000),
      expertProfileId: host.expertProfileId,
      trialEnabled: true,
      trialDurationMinutes: 30,
    },
  });
  const book = (acceptSeatClash?: boolean) =>
    prisma.$transaction((tx) =>
      bookTrialInTx(tx, {
        learnerProfileId: buyer.learnerProfileId,
        expertProfileId: host.expertProfileId,
        mentorshipPlanId: plan.id,
        organizationId: null,
        learnerUserId: buyer.userId,
        expertUserId: host.userId,
        paid: false,
        agreedPricePaise: 0,
        startsAt: STARTS_AT,
        endsAt: new Date(STARTS_AT.getTime() + 30 * 60_000),
        acceptSeatClash,
      }),
    );
  await expect(book()).rejects.toMatchObject({
    code: "SEAT_CLASH_UNCONFIRMED",
  });
  await expect(book(true)).resolves.toMatchObject({ status: "SCHEDULED" });
});
