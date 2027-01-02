/** Group-event seeds for the database tier: a verified host's webinar and its seat holders. */
import { afterAll } from "vitest";
import { randomUUID } from "node:crypto";
import { Prisma, type PaymentStatus } from "@prisma/client";
import prisma from "../../../lib/prisma";
import { seedUser } from "../seed";
import { HOUR_MS, futureAt, seedHost, type SeededHost } from "./harness";

/** A verified host with a published webinar of `capacity` seats at `startsAt`. */
export async function seedWebinar(
  args: {
    capacity: number;
    startsAt?: Date;
    price?: number;
    host?: SeededHost;
  } = {
    capacity: 20,
  },
) {
  const host = args.host ?? (await seedHost());
  await prisma.expertProfile.update({
    where: { id: host.expertProfileId },
    data: { verificationStatus: "VERIFIED" },
  });
  const startsAt = args.startsAt ?? futureAt(6, 9);
  const endsAt = new Date(startsAt.getTime() + HOUR_MS);
  const plan = await prisma.webinarPlan.create({
    data: {
      title: `Database tier webinar ${randomUUID().slice(0, 8)}`,
      pricePaise: BigInt(args.price ?? 50_000),
      maxParticipants: args.capacity,
      expertProfileId: host.expertProfileId,
    },
  });
  const webinar = await prisma.webinar.create({
    data: {
      webinarPlanId: plan.id,
      status: "SCHEDULED",
      maxParticipants: args.capacity,
    },
  });
  const appointment = await prisma.appointment.create({
    data: { appointmentType: "WEBINAR", webinarId: webinar.id },
  });
  await prisma.appointmentOccurrence.create({
    data: {
      appointmentId: appointment.id,
      ordinal: 1,
      startsAt,
      endsAt,
      isTentative: false,
      expertProfileId: host.expertProfileId,
    },
  });
  await prisma.appointmentParticipant.create({
    data: {
      appointmentId: appointment.id,
      userId: host.userId,
      role: "EXPERT",
      status: "CONFIRMED",
    },
  });
  return {
    host,
    planId: plan.id,
    webinarId: webinar.id,
    appointmentId: appointment.id,
    startsAt,
    endsAt,
  };
}
export type SeededWebinar = Awaited<ReturnType<typeof seedWebinar>>;

/** A buyer who can check out: a learner profile with a billing state. */
export async function seedSeatBuyer() {
  const { userId } = await seedUser("USER", "learner");
  await prisma.learnerProfile.create({
    data: { userId, billingStateCode: "29" },
  });
  return { userId };
}

/** A seat already held on the webinar with its own payment (e.g. a buyer mid-checkout), ₹500 unless priced. */
export async function seedHeldSeat(
  webinar: SeededWebinar,
  args: { status: PaymentStatus; expiresAt: Date | null; pricePaise?: number },
) {
  const buyer = await seedSeatBuyer();
  const price = BigInt(args.pricePaise ?? 50_000);
  const payment = await prisma.payment.create({
    data: {
      amountPaise: price,
      originalAmountPaise: price,
      paymentMethod: "CARD",
      paymentIntent: `order_dbtier_${randomUUID()}`,
      paymentGateway: "RAZORPAY",
      paymentStatus: args.status,
      userId: buyer.userId,
      appointmentId: webinar.appointmentId,
      isMockPayment: true,
      expiresAt: args.expiresAt,
      legs: { create: [{ source: "CARD", amountPaise: price }] },
    },
  });
  await prisma.appointmentParticipant.create({
    data: {
      appointmentId: webinar.appointmentId,
      userId: buyer.userId,
      role: "LEARNER",
      status: args.status === "SUCCEEDED" ? "CONFIRMED" : "HELD",
      paymentId: payment.id,
    },
  });
  return { buyer, payment };
}

/** Seats that hold a place right now, read straight from the table. */
export async function liveSeatCount(appointmentId: string): Promise<number> {
  const [{ seats }] = await prisma.$queryRaw<{ seats: number }[]>(Prisma.sql`
    SELECT count(*)::int AS seats
    FROM "AppointmentParticipant" p
    LEFT JOIN "Payment" pay ON pay.id = p."paymentId"
    WHERE p."appointmentId" = ${appointmentId}
      AND p.role = 'LEARNER'
      AND (p.status = 'CONFIRMED'
        OR (p.status = 'HELD' AND pay."paymentStatus" = 'PENDING'
            AND (pay."expiresAt" IS NULL OR pay."expiresAt" > now())))`);
  return seats;
}

/** The checkout body a seat buyer sends. */
export function seatCheckoutInput(webinar: SeededWebinar, key: string) {
  return {
    appointmentType: "WEBINAR" as const,
    planId: webinar.planId,
    eventId: webinar.webinarId,
    paymentGateway: "RAZORPAY" as const,
    clientIdempotencyKey: key,
    consumerStateCode: "29",
  };
}

export type { SeededHost };

/**
 * The appointments a suite seats buyers on; when the suite ends, their orders it left unpaid are
 * closed PENDING to FAILED, so a later suite's reconcile pass, which reads stale PENDING orders, never meets them.
 */
export function closeUnpaidSeatOrdersAfterAll(): string[] {
  const appointmentIds: string[] = [];
  afterAll(async () => {
    await prisma.payment.updateMany({
      where: {
        appointmentId: { in: appointmentIds },
        paymentStatus: "PENDING",
      },
      data: { paymentStatus: "FAILED" },
    });
  });
  return appointmentIds;
}
