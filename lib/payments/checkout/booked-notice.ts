// The booked notice for a booking checkout or a free approval confirms itself, which no capture follows.

import prisma, { type Tx } from "@/lib/prisma";
import type { StagedNotificationBundle } from "@/lib/novu/stage-then-attempt";
import type { PreparedSpecEmails } from "@/lib/email/senders/shared";
import { reportSentryError } from "@/lib/observability/report";
import type { PlanRoom } from "@/schemas/plan-feasibility";
import {
  APPOINTMENT_FOR_EMAILS_INCLUDE,
  prepareBookedEmails,
  stageBookedBells,
  stageBookedEmails,
  mentorshipBoughtKey,
  saleShortfall,
  type AppointmentForEmails,
  type Booker,
} from "@/lib/payments/webhooks/staged-emails";

/** The join a checkout committed: the seat and the SEAT history row its registration or rejoin wrote. */
export interface SeatJoin {
  participantId: string;
  joinId: string;
}

/** The join the buyer's checkout just wrote on this event: its latest registration or rejoin SEAT row. */
export async function readSeatJoin(
  tx: Pick<Tx, "bookingStatusHistory">,
  appointmentId: string,
  userId: string,
): Promise<SeatJoin | null> {
  const row = await tx.bookingStatusHistory.findFirst({
    where: {
      entity: "SEAT",
      appointmentId,
      actorUserId: userId,
      reason: { in: ["registered", "rejoined"] },
    },
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    select: { id: true, entityId: true },
  });
  return row ? { participantId: row.entityId, joinId: row.id } : null;
}

/** Keyed per seat and join, so a rejoin gets its own notice and a re-stage of one join does not. */
export const seatRegisteredKey = (participantId: string, joinId: string) =>
  `seat-registered:${participantId}:${joinId}`;

/** One payment, one booking confirmed at checkout: its notice is keyed on the payment. */
export const checkoutBookedKey = (paymentId: string) =>
  `checkout-booked:${paymentId}`;

/** A free request is confirmed by its approval, which happens once: its notice is keyed on the request. */
export const approvedRequestKey = (consultationId: string) =>
  `request-approved:${consultationId}`;

/** A booked notice, read and rendered before the commit opens, so the commit only inserts its rows. */
export interface PreparedSeatNotice {
  booker: Booker;
  appointment: AppointmentForEmails;
  emails: PreparedSpecEmails | null;
}

/** The booking and every relation its notice names, in one joined statement. */
function readAppointmentForNotice(
  db: Pick<Tx, "appointment">,
  appointmentId: string,
): Promise<AppointmentForEmails | null> {
  return db.appointment.findUnique({
    where: { id: appointmentId },
    include: APPOINTMENT_FOR_EMAILS_INCLUDE,
    relationLoadStrategy: "join",
  });
}

/**
 * Reads the booking and renders the booked email outside any transaction. Null when the
 * read fails, and the commit then reads and renders in its own transaction instead.
 */
export async function prepareSeatNotice(args: {
  appointmentType: "WEBINAR" | "CLASS";
  eventId: string;
  userId: string;
  paidBy: string | null;
}): Promise<PreparedSeatNotice | null> {
  try {
    const event =
      args.appointmentType === "WEBINAR"
        ? await prisma.webinar.findUnique({
            where: { id: args.eventId },
            select: { appointment: { select: { id: true } } },
          })
        : await prisma.class.findUnique({
            where: { id: args.eventId },
            select: { appointment: { select: { id: true } } },
          });
    const appointmentId = event?.appointment?.id;
    const learner = await prisma.user.findUnique({
      where: { id: args.userId },
      select: { name: true },
    });
    const appointment = appointmentId
      ? await readAppointmentForNotice(prisma, appointmentId)
      : null;
    if (!learner || !appointment) return null;
    const booker = {
      userId: args.userId,
      user: { name: learner.name },
      paidBy: args.paidBy,
    };
    return {
      booker,
      appointment,
      emails: await prepareBookedEmails(
        booker,
        appointment,
        args.appointmentType,
      ),
    };
  } catch (error) {
    reportSentryError(error, {
      subsystem: "payments",
      op: "checkout.seat-notice.prepare",
      level: "warning",
    });
    return null;
  }
}

/** The notice's booking read on the commit's transaction, for a booker already known. */
async function readBookedNoticeTx(
  tx: Tx,
  appointmentId: string,
  booker: Booker,
): Promise<PreparedSeatNotice | null> {
  const appointment = await readAppointmentForNotice(tx, appointmentId);
  return appointment ? { booker, appointment, emails: null } : null;
}

/**
 * Stages the "you're registered" bell and emails for an event seat checkout confirms on the
 * commit's transaction, so the notice commits, or rolls back, with the join it announces.
 * The join id only keys the bell; the email was rendered before the commit opened.
 */
export async function stageSeatNoticeTx(
  tx: Tx,
  args: {
    appointmentId: string;
    userId: string;
    appointmentType: "WEBINAR" | "CLASS";
    join: SeatJoin;
    prepared: PreparedSeatNotice | null;
    paidBy: string | null;
  },
): Promise<StagedNotificationBundle> {
  const key = seatRegisteredKey(args.join.participantId, args.join.joinId);
  // Only a preparation that failed, or one for another appointment, reads and renders here.
  let ready =
    args.prepared?.appointment.id === args.appointmentId ? args.prepared : null;
  if (!ready) {
    const learner = await tx.user.findUnique({
      where: { id: args.userId },
      select: { name: true },
    });
    ready = learner
      ? await readBookedNoticeTx(tx, args.appointmentId, {
          userId: args.userId,
          user: { name: learner.name },
          paidBy: args.paidBy,
        })
      : null;
  }
  if (!ready) return {};
  const { appointment } = ready;
  // The commit decides the payer line; an email prepared with another one renders again here.
  const booker = { ...ready.booker, paidBy: args.paidBy };
  const emails = await stageBookedEmails(
    tx,
    booker,
    appointment,
    args.appointmentType,
    ready.emails,
  );
  const bells = await stageBookedBells(
    tx,
    booker,
    appointment,
    args.appointmentType,
    key,
  );
  return {
    bells,
    emails: [{ rows: emails, emailType: "APPOINTMENT_BOOKED" }],
  };
}

/**
 * Stages a consultation's booked notice, or a mentorship's notice to its expert, on the
 * commit's tx; rendered here because its appointment exists only after this commit's write.
 * The buyer's name was read before it.
 */
export async function stageOneToOneNoticeTx(
  tx: Tx,
  args: {
    appointmentId: string;
    appointmentType: "CONSULTATION" | "MENTORSHIP";
    userId: string;
    buyerName: string;
    paymentId: string;
    paidBy: string | null;
    /** A mentorship's count from this commit's own check; `free` when nothing was charged. */
    sold?: { room: PlanRoom; free: boolean } | null;
  },
): Promise<StagedNotificationBundle> {
  const ready = await readBookedNoticeTx(tx, args.appointmentId, {
    userId: args.userId,
    user: { name: args.buyerName },
    paidBy: args.paidBy,
    shortfall: args.sold
      ? saleShortfall(args.sold.room, new Date(), args.sold.free)
      : null,
  });
  if (!ready) return {};
  const emails = await stageBookedEmails(
    tx,
    ready.booker,
    ready.appointment,
    args.appointmentType,
  );
  const bells = await stageBookedBells(
    tx,
    ready.booker,
    ready.appointment,
    args.appointmentType,
    args.appointmentType === "MENTORSHIP"
      ? mentorshipBoughtKey(args.paymentId)
      : checkoutBookedKey(args.paymentId),
  );
  return {
    bells,
    emails: [{ rows: emails, emailType: "APPOINTMENT_BOOKED" }],
  };
}

/**
 * Reads a free consultation request and renders its booked email before the approval commit
 * opens. Null when the read fails, and the commit then reads and renders in its own transaction.
 */
export async function prepareApprovedRequestNotice(
  consultationId: string,
): Promise<PreparedSeatNotice | null> {
  try {
    const consultation = await prisma.consultation.findUnique({
      where: { id: consultationId },
      select: {
        requestedBy: {
          select: { userId: true, user: { select: { name: true } } },
        },
        appointment: { select: { id: true } },
      },
      relationLoadStrategy: "join",
    });
    const requestedBy = consultation?.requestedBy;
    const appointment = consultation?.appointment
      ? await readAppointmentForNotice(prisma, consultation.appointment.id)
      : null;
    if (!requestedBy || !appointment) return null;
    const booker = {
      userId: requestedBy.userId,
      user: { name: requestedBy.user.name },
    };
    return {
      booker,
      appointment,
      emails: await prepareBookedEmails(booker, appointment, "CONSULTATION"),
    };
  } catch (error) {
    reportSentryError(error, {
      subsystem: "payments",
      op: "approval.booked-notice.prepare",
      level: "warning",
    });
    return null;
  }
}

/**
 * Stages the booked bell and emails for a free request on the approval commit's transaction,
 * so the buyer hears the booking is confirmed exactly when it is.
 */
export async function stageApprovedRequestNoticeTx(
  tx: Tx,
  args: {
    consultationId: string;
    appointmentId: string;
    booker: Booker;
    prepared: PreparedSeatNotice | null;
  },
): Promise<StagedNotificationBundle> {
  const ready =
    args.prepared?.appointment.id === args.appointmentId
      ? args.prepared
      : await readBookedNoticeTx(tx, args.appointmentId, args.booker);
  if (!ready) return {};
  const emails = await stageBookedEmails(
    tx,
    ready.booker,
    ready.appointment,
    "CONSULTATION",
    ready.emails,
  );
  const bells = await stageBookedBells(
    tx,
    ready.booker,
    ready.appointment,
    "CONSULTATION",
    approvedRequestKey(args.consultationId),
  );
  return {
    bells,
    emails: [{ rows: emails, emailType: "APPOINTMENT_BOOKED" }],
  };
}
