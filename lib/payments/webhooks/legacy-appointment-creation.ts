/**
 * Legacy Webhook Appointment Creation
 *
 * Isolates the backwards-compatibility path where a payment capture arrives
 * with `payment.appointmentId === null` (or is driven through the admin
 * recovery endpoint) and must construct the appointment from webhook metadata.
 */

import {
  AppointmentStatus,
  AppointmentsType,
  PaymentStatus,
} from "@prisma/client";
import type { Tx } from "@/lib/prisma";
import { buildOccurrenceForWindow } from "@/lib/appointments/occurrences";
import { lockHostTimeInTx } from "@/lib/booking/allocation/host-time-locks";
import { firstCycleWindow, purchaseTermsOf } from "@/lib/booking/entitlement";
import { recordParticipants } from "@/lib/booking/participants";
import { appendCreationHistory } from "@/lib/booking/transitions";
import { seatPayerOrganizationId } from "@/lib/data/org-sponsored-seats";
import { isOrgFundedLegs } from "@/lib/payments/org-funded";
import { recordSystemErrorSafe } from "@/lib/enterprise/system-events";
import { getClassCapacity, getWebinarCapacity } from "@/lib/events/capacity";
import { reportSentryError } from "@/lib/observability/report";
import { resolveSchedulingTimezone } from "@/lib/scheduling/schedulingTimezone";
import { seatHoldingParticipant } from "@/utils/scheduling-engine/occupancyPolicy";
import type { PaymentWithUser } from "./staged-emails";

export interface ConsultationData {
  planId: string;
  startsAt: string;
  endsAt: string;
  notes?: string;
  learnerProfileId: string;
  userId: string;
  /** The plan price the order was placed at, from the captured payment. */
  agreedPricePaise: number;
}

export interface SubscriptionData {
  planId: string;
  startsAt?: string;
  endsAt?: string;
  schedulingPeriodStartsAt?: string;
  schedulingPeriodEndsAt?: string;
  notes?: string;
  learnerProfileId: string;
  userId: string;
}

export interface EventData {
  eventId: string;
  userId: string;
  organizationId: string | null;
}

/**
 * Thrown when a recovery's CAS link write matches zero rows because another
 * writer linked the appointment first.
 */
export class RecoveryAlreadyDoneError extends Error {
  readonly code = "ALREADY_RECOVERED" as const;
  readonly httpStatus = 409 as const;
  constructor(paymentId: string) {
    super(`Payment ${paymentId} already has an appointment linked`);
    this.name = "RecoveryAlreadyDoneError";
  }
}

/** Thrown when a recovery finds the capture refunded, marked for refund or disputed. */
export class RecoveryRefusedError extends Error {
  readonly code = "PAYMENT_RETURNED" as const;
  readonly httpStatus = 409 as const;
  constructor(paymentId: string) {
    super(
      `Payment ${paymentId} has a refund, an owed-refund marker or an open or lost dispute, so it cannot be booked.`,
    );
    this.name = "RecoveryRefusedError";
  }
}

export async function createAppointmentFromWebhook(
  tx: Tx,
  metadata: Record<string, string>,
  payment: PaymentWithUser,
) {
  const {
    appointmentType,
    planId,
    eventId,
    startsAt,
    endsAt,
    schedulingPeriodStartsAt,
    schedulingPeriodEndsAt,
    notes,
  } = metadata;

  if (!payment.user.learnerProfile) {
    throw new Error("User profile not found for payment");
  }

  const learnerProfileId = payment.user.learnerProfile.id;
  const userId = payment.user.id;

  let appointment;
  /** An event seat carries the org only when the org's money paid for it. */
  const seatOrg = async () =>
    seatPayerOrganizationId(
      payment.organizationId,
      isOrgFundedLegs(
        await tx.paymentLeg.findMany({
          where: { paymentId: payment.id },
          select: { source: true },
        }),
      ),
    );

  switch (appointmentType) {
    case AppointmentsType.CONSULTATION:
      appointment = await createConsultation(tx, {
        planId,
        startsAt,
        endsAt,
        notes,
        learnerProfileId,
        userId,
        agreedPricePaise: payment.originalAmountPaise,
      });
      break;
    case AppointmentsType.MENTORSHIP:
      console.warn(
        JSON.stringify({
          event: "legacy_subscription_creation",
          warning:
            "Creating subscription via webhook - expected only for old payments",
          paymentId: payment.id,
          planId,
          timestamp: new Date().toISOString(),
        }),
      );
      appointment = await createSubscription(tx, {
        planId,
        startsAt,
        endsAt,
        schedulingPeriodStartsAt,
        schedulingPeriodEndsAt,
        notes,
        learnerProfileId,
        userId,
      });
      break;
    case AppointmentsType.WEBINAR:
      appointment = await createWebinar(tx, {
        eventId,
        userId,
        organizationId: await seatOrg(),
      });
      break;
    case AppointmentsType.CLASS:
      appointment = await createClass(tx, {
        eventId,
        userId,
        organizationId: await seatOrg(),
      });
      break;
    default:
      throw new Error(`Unsupported appointment type: ${appointmentType}`);
  }

  // A group-event creator refused to seat the buyer (the event is full). No
  // appointment, so there is nothing to link: the caller refunds the capture.
  if (!appointment) return null;

  const linked = await tx.payment.updateMany({
    where: {
      id: payment.id,
      paymentStatus: PaymentStatus.SUCCEEDED,
      appointmentId: null,
    },
    data: { appointmentId: appointment.id },
  });
  if (linked.count === 0) throw new RecoveryAlreadyDoneError(payment.id);

  return appointment;
}

/** Another open transaction is writing the expert's or the learner's time of a legacy 1:1 capture. */
export class LegacyHostTimeHeldError extends Error {
  constructor(startsAt: Date) {
    super(`The time at ${startsAt.toISOString()} is being booked`);
    this.name = "LegacyHostTimeHeldError";
  }
}

async function createConsultation(tx: Tx, data: ConsultationData) {
  // A plan never changes expert, so naming whose time to lock may come first.
  const plan = await tx.consultationPlan.findUnique({
    where: { id: data.planId },
    select: {
      expertProfileId: true,
      expertProfile: { select: { userId: true } },
    },
  });
  const consultantUserId = plan?.expertProfile?.userId;
  if (!plan || !consultantUserId) {
    throw new Error(
      "Consultation plan has no consultant user; cannot create booking",
    );
  }

  const { startsAt, endsAt } = data;
  await lockHostTimeInTx(
    tx,
    [{ expertProfileId: plan.expertProfileId, startsAt, endsAt }],
    (held) => new LegacyHostTimeHeldError(held.startsAt),
    [{ userId: data.userId, startsAt, endsAt }],
  );

  const consultation = await tx.consultation.create({
    data: {
      consultationPlanId: data.planId,
      status: AppointmentStatus.PENDING,
      requestedById: data.learnerProfileId,
      requestNotes: data.notes,
      bookingSource: "DIRECT_CHECKOUT",
      agreedPricePaise: data.agreedPricePaise,
    },
  });

  const occurrence = buildOccurrenceForWindow({
    startsAt: new Date(startsAt),
    endsAt: new Date(endsAt),
    expertProfileId: plan.expertProfileId,
    isTentative: false,
  });

  const appointment = await tx.appointment.create({
    data: {
      appointmentType: AppointmentsType.CONSULTATION,
      consultationId: consultation.id,
      occurrences: { create: occurrence },
      participants: {
        create: [
          { userId: consultantUserId, role: "EXPERT", status: "CONFIRMED" },
          { userId: data.userId, role: "LEARNER", status: "CONFIRMED" },
        ],
      },
    },
    include: {
      occurrences: true,
    },
  });

  await appendCreationHistory(
    tx,
    "CONSULTATION",
    consultation.id,
    consultation.status,
    {
      appointmentId: appointment.id,
    },
  );

  return appointment;
}

async function createSubscription(tx: Tx, data: SubscriptionData) {
  const plan = await tx.mentorshipPlan.findUnique({
    where: { id: data.planId },
    include: {
      expertProfile: { select: { user: { select: { timezone: true } } } },
    },
  });
  if (!plan) throw new Error("Subscription plan not found");

  const schedulingTimezone = resolveSchedulingTimezone(
    plan.expertProfile?.user?.timezone,
  );
  const { start: startDate, end: endDate } = firstCycleWindow(
    plan,
    data.schedulingPeriodStartsAt
      ? new Date(data.schedulingPeriodStartsAt)
      : new Date(),
    schedulingTimezone,
  );

  const subscription = await tx.mentorship.create({
    data: {
      mentorshipPlanId: data.planId,
      status: AppointmentStatus.PENDING,
      requestedById: data.learnerProfileId,
      requestNotes: data.notes,
      bookingSource: "DIRECT_CHECKOUT",
      schedulingPeriodStartsAt: startDate,
      schedulingPeriodEndsAt: endDate,
      schedulingTimezone,
      ...purchaseTermsOf(plan, startDate, schedulingTimezone),
    },
  });

  const wrapper = await tx.appointment.create({
    data: {
      appointmentType: AppointmentsType.MENTORSHIP,
      mentorshipId: subscription.id,
    },
    include: {
      occurrences: true,
    },
  });

  await appendCreationHistory(
    tx,
    "MENTORSHIP",
    subscription.id,
    subscription.status,
    {
      appointmentId: wrapper.id,
    },
  );

  return wrapper;
}

/**
 * A legacy-shape capture for an event that is already full. Checkout gated
 * capacity inside its own transaction, but this path runs minutes-to-hours
 * later (an order predating the pre-created appointment, or an admin recovery),
 * so the room it quoted is not the room that is left.
 *
 * Returning null is the refusal: the caller routes the capture to the
 * `captured_after_release` arm, which refunds it in full. Throwing would roll
 * the SUCCEEDED stamp back and the gateway would re-drive the webhook into the
 * same wall forever; overselling would put a seat on the roster the host never
 * agreed to sell.
 */
async function refuseFullEventCapture(
  tx: Tx,
  args: {
    kind: "webinar" | "class";
    eventId: string;
    appointmentId: string;
    userId: string;
    registered: number;
    max: number;
  },
): Promise<null> {
  // Through the tx (PG_POOL_MAX=1); a global-client insert would deadlock.
  await recordSystemErrorSafe({
    organizationId: null,
    category: "PAYMENT",
    summary: `Capture for ${args.kind} ${args.eventId} cannot be seated — it is full (${args.registered}/${args.max}) and the money is being returned`,
    err: new Error("CAPTURE_CANNOT_SEAT_FULL_EVENT"),
    context: {
      entityType: args.kind,
      entityId: args.eventId,
      appointmentId: args.appointmentId,
      userId: args.userId,
      registered: args.registered,
      max: args.max,
    },
    correlationId: `capture-cannot-seat:${args.appointmentId}`,
    db: tx,
  });
  reportSentryError(new Error("CAPTURE_CANNOT_SEAT_FULL_EVENT"), {
    subsystem: "payments",
    expected: true,
    level: "warning",
    contexts: {
      booking: {
        appointmentId: args.appointmentId,
        entityType: args.kind,
        entityId: args.eventId,
        userId: args.userId,
      },
    },
  });
  console.error(
    JSON.stringify({
      event: "capture_cannot_seat_full_event",
      appointmentId: args.appointmentId,
      eventId: args.eventId,
      eventType: args.kind,
      userId: args.userId,
      registered: args.registered,
      max: args.max,
      action_required: "auto-refund attempted; reconcile only if it failed",
      timestamp: new Date().toISOString(),
    }),
  );
  return null;
}

/**
 * Seat the buyer on the webinar's own wrapper. The capacity read excludes the
 * host (a host does not consume a seat) and the buyer, so a redelivered capture
 * is not refused by a room their own live seat helped fill.
 */
async function createWebinar(tx: Tx, data: EventData) {
  const webinar = await tx.webinar.findUnique({
    where: { id: data.eventId },
    include: {
      // `participants` is load-bearing: `getWebinarCapacity` throws without it
      // rather than counting a sold-out event as open.
      webinarPlan: {
        select: {
          maxParticipants: true,
          expertProfile: { select: { userId: true } },
        },
      },
      appointment: {
        include: {
          occurrences: true,
          participants: {
            where: seatHoldingParticipant(new Date()),
            select: { userId: true },
          },
        },
      },
    },
  });
  if (!webinar) throw new Error("Webinar not found");

  const masterSlot = webinar.appointment?.occurrences?.[0];
  if (!webinar.appointment || !masterSlot) {
    throw new Error("Webinar has not been scheduled. Cannot create booking.");
  }

  // The checkout capacity gate, replayed against the roster as it stands now.
  // The reading is required: an unreadable capacity aborts the transaction.
  const capacity = getWebinarCapacity({
    webinar,
    plan: webinar.webinarPlan,
    excludeUserIds: [
      webinar.webinarPlan.expertProfile?.userId,
      data.userId,
    ].filter((id): id is string => !!id),
  });
  if (capacity.isFull) {
    return await refuseFullEventCapture(tx, {
      kind: "webinar",
      eventId: data.eventId,
      appointmentId: webinar.appointment.id,
      userId: data.userId,
      registered: capacity.registered,
      max: capacity.max,
    });
  }

  // Birth seat HELD so confirmExistingAppointment's liveness CAS governs promotion to CONFIRMED.
  await recordParticipants(
    tx,
    webinar.appointment.id,
    [{ userId: data.userId, role: "LEARNER" }],
    { status: "HELD", organizationId: data.organizationId },
  );

  const createdAppointment = await tx.appointment.findUnique({
    where: { id: webinar.appointment.id },
    include: { occurrences: true },
  });
  if (!createdAppointment) {
    throw new Error("Failed to fetch created appointment");
  }
  return createdAppointment;
}

async function createClass(tx: Tx, data: EventData) {
  const classInstance = await tx.class.findUnique({
    where: { id: data.eventId },
    include: {
      // As in the webinar arm: without `participants` the capacity call throws
      // instead of counting zero.
      classPlan: {
        select: {
          maxParticipants: true,
          expertProfile: { select: { userId: true } },
        },
      },
      appointment: {
        include: {
          occurrences: { select: { id: true } },
          participants: {
            where: seatHoldingParticipant(new Date()),
            select: { userId: true },
          },
        },
      },
    },
  });
  if (!classInstance) throw new Error("Class not found");

  const wrapper = classInstance.appointment;
  if (!wrapper || wrapper.occurrences.length === 0) {
    throw new Error("Class has not been scheduled. Cannot create booking.");
  }

  // The checkout capacity gate, replayed now: the first-confirmed-wins recheck
  // in confirmExistingAppointment skips group events, so nothing else stops a
  // recovery capture from seating a buyer past the room.
  const capacity = getClassCapacity({
    classInstance,
    plan: classInstance.classPlan,
    excludeUserIds: [
      classInstance.classPlan.expertProfile?.userId,
      data.userId,
    ].filter((id): id is string => !!id),
  });
  if (capacity.isFull) {
    return await refuseFullEventCapture(tx, {
      kind: "class",
      eventId: data.eventId,
      appointmentId: wrapper.id,
      userId: data.userId,
      registered: capacity.registered,
      max: capacity.max,
    });
  }

  // Birth seat HELD so confirmExistingAppointment's liveness CAS governs promotion to CONFIRMED.
  await recordParticipants(
    tx,
    wrapper.id,
    [{ userId: data.userId, role: "LEARNER" }],
    { status: "HELD", organizationId: data.organizationId },
  );

  const createdAppointment = await tx.appointment.findUnique({
    where: { id: wrapper.id },
    include: { occurrences: true },
  });
  if (!createdAppointment) {
    throw new Error("Failed to fetch created appointment");
  }
  return createdAppointment;
}
