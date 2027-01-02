/**
 * A paid 1:1 or plan session and the real doors that move it: ask, answer,
 * take back, place a time, and the state an earlier build left an open move in.
 * The suite mocks `auth-helpers` with `authHelpersMock` from ./harness-edges.
 */
import { NextRequest } from "next/server";
import prisma from "../../../lib/prisma";
import {
  HOUR_MS,
  seedHost,
  seedLearner,
  seedOneToOne,
  type SeededHost,
  type SeededLearner,
} from "./harness";
import { requestUser, sessionUser } from "./harness-edges";
import { halfHourStarts, publishEveryHour } from "./harness-host";

type Side = "learner" | "expert";
export type Parties = { host: SeededHost; learner: SeededLearner };

export function signIn(side: Side, parties: Parties): void {
  sessionUser.current = userOf(side, parties);
}

const userOf = (side: Side, { host, learner }: Parties) =>
  side === "learner"
    ? {
        id: learner.userId,
        role: "LEARNER",
        learnerProfileId: learner.learnerProfileId,
        expertProfileId: null,
        name: "Learner",
      }
    : {
        id: host.userId,
        role: "EXPERT",
        learnerProfileId: null,
        expertProfileId: host.expertProfileId,
        name: "Expert",
      };

/** A paid, confirmed one-hour session with an expert who publishes every hour. */
export async function seedPaidSession(
  kind: "consultation" | "mentorship",
  startsAt: Date,
) {
  const host = await seedHost();
  await publishEveryHour(host);
  const learner = await seedLearner();
  const booking = await seedOneToOne(
    kind,
    host,
    learner,
    { startsAt, endsAt: new Date(startsAt.getTime() + HOUR_MS) },
    {
      status: "APPROVED",
      isTentative: false,
      payment: { status: "SUCCEEDED", expiresAt: null },
    },
  );
  return {
    ...booking,
    kind,
    host,
    learner,
    startsAt,
    eventId: (booking.consultationId ?? booking.mentorshipId)!,
    paymentId: booking.payment!.id,
  };
}
export type PaidSession = Awaited<ReturnType<typeof seedPaidSession>>;

type Handler = (
  request: NextRequest,
  context: { params: Promise<{ appointmentId: string }> },
) => Promise<Response>;

async function post(
  handler: Handler,
  path: string,
  appointmentId: string,
  body: unknown,
) {
  const response = await handler(
    new NextRequest(
      `http://localhost/api/appointments/${appointmentId}/reschedule${path}`,
      {
        method: "POST",
        body: JSON.stringify(body),
        headers: { "Content-Type": "application/json" },
      },
    ),
    { params: Promise.resolve({ appointmentId }) },
  );
  const json: { code?: string; outcome?: string; message?: string } =
    await response.json();
  return { status: response.status, ...json };
}

/** An hour from `at` as the two half-hours the route takes. */
export const hourAt = (at: Date) =>
  halfHourStarts(at).map((startsAt) => ({
    startsAt,
    endsAt: new Date(new Date(startsAt).getTime() + HOUR_MS / 2).toISOString(),
  }));

/** One side asks to move the booking, or `slotIds` of it; without `to` any time works. */
export async function askToMove(
  side: Side,
  booking: Parties & { appointmentId: string },
  ask: { to?: Date; slotIds?: string[] } = {},
) {
  signIn(side, booking);
  const { POST } =
    await import("../../../app/api/appointments/[appointmentId]/reschedule/route");
  return post(POST, "", booking.appointmentId, {
    ...(ask.to ? { proposedSlots: hourAt(ask.to) } : {}),
    ...(ask.slotIds ? { slotIds: ask.slotIds } : {}),
  });
}

export async function answerMove(
  side: Side,
  booking: Parties & { appointmentId: string },
  action: "accept" | "decline",
) {
  const { POST } =
    await import("../../../app/api/appointments/[appointmentId]/reschedule/respond/route");
  return requestUser.run(userOf(side, booking), () =>
    post(POST, "/respond", booking.appointmentId, { action }),
  );
}

export async function withdrawMove(
  side: Side,
  booking: Parties & { appointmentId: string },
) {
  const { POST } =
    await import("../../../app/api/appointments/[appointmentId]/reschedule/withdraw/route");
  return requestUser.run(userOf(side, booking), () =>
    post(POST, "/withdraw", booking.appointmentId, {}),
  );
}

/** The expert places an hour from `at` on the allocate page, or lets Auto pick. */
export async function placeTime(
  booking: { kind: "consultation" | "mentorship"; eventId: string },
  at: Date | "auto",
  expectedTentativeSlotCount?: number,
) {
  const { allocate } = await import("../../../lib/booking/allocation");
  return allocate({
    eventType: booking.kind,
    eventId: booking.eventId,
    expectedTentativeSlotCount,
    ...(at === "auto"
      ? { mode: "auto" as const }
      : { mode: "manual" as const, slots: halfHourStarts(at) }),
  });
}

/** The booking's live sessions, its parent's status and its newest move. */
export async function movedState(appointmentId: string) {
  const row = await prisma.appointment.findUniqueOrThrow({
    where: { id: appointmentId },
    select: {
      consultation: { select: { status: true, requestedAt: true } },
      mentorship: { select: { status: true, requestedAt: true } },
      trial: { select: { status: true, requestedAt: true } },
      occurrences: {
        where: { deletedAt: null },
        orderBy: { startsAt: "asc" },
        select: {
          id: true,
          startsAt: true,
          completionStatus: true,
          isTentative: true,
        },
      },
      rescheduleRequests: {
        orderBy: { createdAt: "desc" },
        take: 1,
        select: { status: true, restoredAt: true, openForAppointmentId: true },
      },
    },
  });
  const parent = row.consultation ?? row.mentorship ?? row.trial;
  return {
    status: parent?.status,
    requestedAt: parent?.requestedAt,
    sessions: row.occurrences,
    move: row.rescheduleRequests[0],
  };
}

/** The open move's deadline passes now. */
export const lapse = (appointmentId: string) =>
  prisma.rescheduleRequest.updateMany({
    where: { openForAppointmentId: appointmentId },
    data: { expiresAt: new Date(Date.now() - 1_000) },
  });

/** Stores the booking's open move as a build before this rule did: its sessions released, a whole booking back to PENDING. */
export async function asReleasedFirst(
  appointmentId: string,
  { wholeBooking = true } = {},
) {
  const move = await prisma.rescheduleRequest.update({
    where: { openForAppointmentId: appointmentId },
    data: { originStatus: "APPROVED" },
    select: { releasedOccurrenceIds: true },
  });
  await prisma.appointmentOccurrence.updateMany({
    where: { id: { in: move.releasedOccurrenceIds } },
    data: { completionStatus: "RESCHEDULED", isTentative: true },
  });
  if (!wholeBooking) return;
  const where = {
    appointment: { id: appointmentId },
    status: "APPROVED" as const,
  };
  const data = { status: "PENDING" as const, requestedAt: new Date() };
  await prisma.consultation.updateMany({ where, data });
  await prisma.mentorship.updateMany({ where, data });
}
