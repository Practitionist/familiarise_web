/** Class-series seeds for the database tier: a class under way, its paid seats, and the host's cancel. */
import { randomUUID } from "node:crypto";
import { NextRequest } from "next/server";
import prisma from "../../../lib/prisma";
import { POST as cancel } from "../../../app/api/appointments/[appointmentId]/cancel/route";
import {
  HOUR_MS,
  seedHost,
  type SeededLearner,
  type SeededHost,
} from "./harness";
import { seedSeatBuyer } from "./harness-seats";
import { sessionUser } from "./harness-session";
import { previewedCancel, shownCancelBody } from "./harness-cancel-quote";
import { grantPlatformCancel } from "../../../lib/booking/platform-cancel";
import { classEnrolmentFrom } from "../../../lib/booking/class-enrolment";

const DAY_MS = 24 * HOUR_MS;

export type ClassShape = { price: number; sessions: number; delivered: number };

/** A class seat's stored sale: `count` sessions, the last `count` of the class's `total`. */
export const soldSessions = (count: number, total = count) => ({
  sessionsPurchased: count,
  sessionsSold: Array.from({ length: count }, (_, i) => total - count + i + 1),
});

/** Ten sessions at ₹100, three already delivered: the exit right needs 3 misses. */
export const CLASS_UNDER_WAY: ClassShape = {
  price: 10_000,
  sessions: 10,
  delivered: 3,
};

/** A class of `sessions`, the first `delivered` already held ten days ago, the rest from two days out. */
export async function seedClassUnderWay(host: SeededHost, shape: ClassShape) {
  const now = Date.now();
  const plan = await prisma.classPlan.create({
    data: {
      title: `Database tier class ${randomUUID().slice(0, 8)}`,
      pricePaise: BigInt(shape.price),
      totalSessions: shape.sessions,
      expertProfileId: host.expertProfileId,
    },
  });
  const cls = await prisma.class.create({
    data: { classPlanId: plan.id, status: "SCHEDULED" },
  });
  const appointment = await prisma.appointment.create({
    data: { appointmentType: "CLASS", classId: cls.id },
  });
  const occurrenceIds: string[] = [];
  for (let i = 0; i < shape.sessions; i += 1) {
    const offsetDays = i < shape.delivered ? i - 10 : i + 2;
    const startsAt = new Date(now + offsetDays * DAY_MS);
    const occ = await prisma.appointmentOccurrence.create({
      data: {
        appointmentId: appointment.id,
        ordinal: i + 1,
        startsAt,
        endsAt: new Date(startsAt.getTime() + HOUR_MS),
        isTentative: false,
        expertProfileId: host.expertProfileId,
        completionStatus: i < shape.delivered ? "COMPLETED" : "SCHEDULED",
      },
    });
    occurrenceIds.push(occ.id);
  }
  await prisma.appointmentParticipant.create({
    data: {
      appointmentId: appointment.id,
      userId: host.userId,
      role: "EXPERT",
      status: "CONFIRMED",
    },
  });
  return { classId: cls.id, appointmentId: appointment.id, occurrenceIds };
}

/** An expert who accepted a co-instructor place on the class's plan. */
export async function acceptedCoInstructor(classId: string) {
  const cohost = await seedHost();
  const { classPlanId } = await prisma.class.findUniqueOrThrow({
    where: { id: classId },
    select: { classPlanId: true },
  });
  const invitation = await prisma.collaborator.create({
    data: {
      expertProfileId: cohost.expertProfileId,
      collaboratorType: "CLASS",
      classPlanId,
      role: "CO_INSTRUCTOR",
      tier: "PRESENTER",
      revenueShareBps: 1000,
    },
  });
  await prisma.collaborator.update({
    where: { id: invitation.id },
    data: { status: "ACCEPTED" },
  });
  return cohost;
}

/**
 * A buyer who paid for the whole class by card twenty days ago and holds a confirmed seat;
 * `unpaid` leaves them mid-checkout instead: a HELD seat on a PENDING payment.
 */
export async function seatClassBuyer(
  cls: { appointmentId: string },
  shape: Pick<ClassShape, "price" | "sessions">,
  { unpaid = false }: { unpaid?: boolean } = {},
) {
  const buyer = await seedSeatBuyer();
  const boughtAt = new Date(Date.now() - 20 * DAY_MS);
  const payment = await prisma.payment.create({
    data: {
      amountPaise: BigInt(shape.price),
      originalAmountPaise: BigInt(shape.price),
      paymentMethod: "CARD",
      paymentIntent: `order_dbtier_${randomUUID()}`,
      paymentGateway: "RAZORPAY",
      paymentStatus: unpaid ? "PENDING" : "SUCCEEDED",
      userId: buyer.userId,
      appointmentId: cls.appointmentId,
      isMockPayment: true,
      createdAt: boughtAt,
      legs: { create: [{ source: "CARD", amountPaise: BigInt(shape.price) }] },
    },
  });
  await prisma.appointmentParticipant.create({
    data: {
      appointmentId: cls.appointmentId,
      userId: buyer.userId,
      role: "LEARNER",
      status: unpaid ? "HELD" : "CONFIRMED",
      paymentId: payment.id,
      ...soldSessions(shape.sessions),
      createdAt: boughtAt,
    },
  });
  return { userId: buyer.userId, paymentId: payment.id };
}

/** Cancels the whole class through the real cancel route as `session`. */
async function cancelAs(
  session: Record<string, unknown>,
  appointmentId: string,
  door?: (request: NextRequest) => void,
  shown: { expectedRefundPaise?: number } = {},
) {
  sessionUser.current = session;
  sessionUser.privileged = door !== undefined;
  const request = new NextRequest(
    `http://localhost/api/appointments/${appointmentId}/cancel`,
    {
      method: "POST",
      body: JSON.stringify({ reason: "SCHEDULE_CONFLICT", ...shown }),
      headers: { "Content-Type": "application/json" },
    },
  );
  door?.(request);
  const res = await cancel(request, {
    params: Promise.resolve({ appointmentId }),
  });
  return { status: res.status, body: (await res.json()) as unknown };
}

/** The host cancels the whole booking through the real cancel route; a paid 1:1 names the refund `shown`. */
export function hostCancels(
  host: SeededHost,
  appointmentId: string,
  shown?: { expectedRefundPaise?: number },
) {
  return cancelAs(
    {
      id: host.userId,
      role: "EXPERT",
      expertProfileId: host.expertProfileId,
      learnerProfileId: null,
      name: "Host",
    },
    appointmentId,
    undefined,
    shown,
  );
}

const learnerSession = (learner: SeededLearner) => ({
  id: learner.userId,
  role: "LEARNER",
  learnerProfileId: learner.learnerProfileId,
  expertProfileId: null,
  name: "Learner",
});

/** The learner cancels their booking through the real cancel route, bound to the figure they were `shown`, or to the one the dialog shows now. */
export async function learnerCancels(
  learner: SeededLearner,
  appointmentId: string,
  shown?: { expectedRefundPaise?: number },
) {
  const session = learnerSession(learner);
  sessionUser.current = session;
  sessionUser.privileged = false;
  const confirmed = shown ?? (await shownCancelBody(appointmentId));
  return cancelAs(session, appointmentId, undefined, confirmed);
}

/** What the real cancel preview shows the learner before they confirm. */
export async function learnerPreviews(
  learner: SeededLearner,
  appointmentId: string,
) {
  sessionUser.current = learnerSession(learner);
  sessionUser.privileged = false;
  return previewedCancel(appointmentId);
}

/** An admin who is not a party cancels the whole class through the audited platform door. */
export function staffCancels(staffUserId: string, appointmentId: string) {
  return cancelAs(
    {
      id: staffUserId,
      role: "ADMIN",
      twoFactorEnabled: true,
      expertProfileId: null,
      learnerProfileId: null,
      name: "Ops",
    },
    appointmentId,
    (request) => grantPlatformCancel(request, `ops-${randomUUID()}`),
  );
}

/** A verified host's two-session class at `price`, both sessions ahead, that admits a late joiner until session 2. */
export async function seedLateJoinClass(host: SeededHost, price: number) {
  await prisma.expertProfile.update({
    where: { id: host.expertProfileId },
    data: { verificationStatus: "VERIFIED" },
  });
  const cls = await seedClassUnderWay(host, {
    price,
    sessions: 2,
    delivered: 0,
  });
  const { classPlanId } = await prisma.class.findUniqueOrThrow({
    where: { id: cls.classId },
    select: { classPlanId: true },
  });
  await prisma.classPlan.update({
    where: { id: classPlanId },
    data: { lateJoinUntilSession: 2 },
  });
  return { ...cls, classPlanId };
}

/** The session numbers the class checkout page shows now; none while enrolment is not open. */
export async function classSessionsOnOffer(classId: string) {
  const cls = await prisma.class.findUniqueOrThrow({
    where: { id: classId },
    select: {
      classPlan: {
        select: {
          pricePaise: true,
          totalSessions: true,
          lateJoinUntilSession: true,
        },
      },
      appointment: { select: { occurrences: true } },
    },
  });
  const enrolment = classEnrolmentFrom({
    pricePaise: cls.classPlan.pricePaise,
    N: cls.classPlan.totalSessions,
    lateJoinUntilSession: cls.classPlan.lateJoinUntilSession,
    sessions: cls.appointment?.occurrences ?? [],
    now: new Date(),
  });
  return enrolment.state === "open" ? enrolment.soldOrdinals : [];
}

/** The checkout body that buys a seat on `cls`, naming the sessions its page shows now. */
export async function classCheckoutInput(
  cls: { classPlanId: string; classId: string },
  key: string,
) {
  return {
    appointmentType: "CLASS" as const,
    planId: cls.classPlanId,
    eventId: cls.classId,
    paymentGateway: "RAZORPAY" as const,
    clientIdempotencyKey: key,
    consumerStateCode: "29",
    classSessionsShown: await classSessionsOnOffer(cls.classId),
  };
}

/** Points a seat at an older platform ladder that wanted 48 hours' notice for a full refund, as if it was sold under it. */
export async function soldUnderTwoDayLadder(seatId: string): Promise<void> {
  const older = await prisma.cancellationPolicy.create({
    data: {
      version: 900 + Math.floor(Math.random() * 2_000_000_000),
      status: "ARCHIVED",
      archivedAt: new Date(),
      tiers: {
        create: [
          { hoursBefore: 48, refundBps: 10_000 },
          { hoursBefore: 2, refundBps: 5_000 },
          { hoursBefore: 0, refundBps: 0 },
        ],
      },
    },
    select: { id: true },
  });
  await prisma.appointmentParticipant.update({
    where: { id: seatId },
    data: { cancellationPolicyId: older.id },
  });
}
