// Seats a registrant on the webinar's shared appointment.

import { seatHoldingParticipant } from "@/utils/scheduling-engine/occupancyPolicy";
import { liveOccurrenceWhere } from "@/lib/appointments/occurrences";
import { recordParticipants } from "@/lib/booking/participants";
import type { Tx } from "@/lib/prisma";
import type { CheckoutInput } from "@/schemas/checkout";
import { AppointmentsType, type ScheduledEventStatus } from "@prisma/client";
import { isUserRegisteredForWebinar } from "@/lib/payments/utils/participants";
import { getWebinarCapacity } from "@/lib/events/capacity";
import {
  assertEventPublished,
  BookingRuleError,
} from "@/lib/booking/booking-rule-error";
import {
  WEBINAR_STARTED_MESSAGE,
  webinarSaleClosed,
} from "@/lib/booking/webinar-sale";
import {
  alreadyHeldSeatError,
  findPriorSeatPayment,
  seatRegistrationFor,
  stampRecordedSeat,
  type PriorSeatPayment,
} from "@/lib/payments/checkout/seats";

/** Refuses a DRAFT, COMPLETED or CANCELLED webinar. */
function assertWebinarLive(status: ScheduledEventStatus): void {
  assertEventPublished(status, "This webinar");
  if (status === "COMPLETED") {
    throw new Error("This webinar has already ended.");
  }
  if (status === "CANCELLED") {
    throw new Error("This webinar has been cancelled.");
  }
}

const webinarUnscheduledError = () =>
  new Error(
    "This webinar has not been scheduled yet. Please wait for the consultant to set a date and time.",
  );

function assertWebinarNotStarted(startsAt: Date | null, at: Date): void {
  if (!startsAt || webinarSaleClosed(startsAt, at)) {
    throw new BookingRuleError("WEBINAR_STARTED", WEBINAR_STARTED_MESSAGE);
  }
}

/** The handler's own refusals of a webinar that takes no new sale, for a check that writes nothing. */
export async function assertWebinarOnSale(
  db: Tx,
  webinarId: string,
): Promise<void> {
  const webinar = await db.webinar.findUnique({
    where: { id: webinarId },
    select: { status: true, appointment: { select: { id: true } } },
  });
  if (!webinar) throw new Error("Webinar not found");
  assertWebinarLive(webinar.status);
  const startsAt = webinar.appointment
    ? await webinarSessionStartsAt(db, webinar.appointment.id)
    : null;
  if (!startsAt) throw webinarUnscheduledError();
  assertWebinarNotStarted(startsAt, new Date());
}

export async function handleWebinarCheckout(
  tx: Tx,
  data: CheckoutInput,
  userId: string,
  _skipPayment: boolean,
  /** #1852 — the org whose money paid for this seat; null for a personal purchase. */
  payerOrganizationId: string | null = null,
) {
  const webinar = await tx.webinar.findUnique({
    where: { id: data.eventId },
    // One joined statement inside the Serializable commit, not one per relation.
    relationLoadStrategy: "join",
    include: {
      webinarPlan: {
        include: {
          expertProfile: true,
        },
      },
      appointment: {
        include: {
          // Live sessions only, earliest first: a moved time leaves a RESCHEDULED row behind.
          occurrences: {
            where: liveOccurrenceWhere,
            orderBy: { startsAt: "asc" },
          },
          participants: {
            where: seatHoldingParticipant(new Date()),
            select: { userId: true },
          },
        },
      },
    },
  });

  if (!webinar) {
    throw new Error("Webinar not found");
  }

  const plan = webinar.webinarPlan;
  const consultantUserId = plan.expertProfile?.userId;
  const capacity = getWebinarCapacity({
    webinar,
    plan,
    excludeUserIds: consultantUserId ? [consultantUserId] : [],
  });

  if (capacity.isFull) {
    // #1757 — a coded refusal (EVENT_FULL, 409), not a fault.
    throw Object.assign(new Error("Webinar is full"), {
      httpStatus: 409,
      code: "EVENT_FULL",
    });
  }

  assertWebinarLive(webinar.status);

  // A webinar with no live session is not on sale: its slot timing would default to now.
  if (!webinar.appointment?.occurrences?.[0]) {
    throw webinarUnscheduledError();
  }

  // Check if user is already registered for this webinar
  const isAlreadyRegistered = isUserRegisteredForWebinar([webinar], userId);
  if (isAlreadyRegistered) {
    throw alreadyHeldSeatError("WEBINAR");
  }

  // Create or reuse appointment
  let appointment = webinar.appointment;
  // Read before the revive below, which would make a left seat look held again.
  let priorSeat: PriorSeatPayment | null = null;
  /** The instant the sale was decided on, and the hold it opened starts at. */
  let heldAt: Date | null = null;
  let sessionStartsAt: Date | null = null;
  if (!appointment) {
    // Webinar appointments are SHARED across registrants — multiple
    // attendees from different orgs can join the same webinar. So we
    // tag with the WebinarPlan owner's org (the event host's org), not
    // the first registrant's booking org. This makes "events we host"
    // discoverable in the org dashboard, and avoids first-registrant-
    // wins org leakage.
    // #1499 — for the same reason no cancellationPolicyId is stamped: one row
    // cannot carry one buyer's terms when several orgs are seated on it. A null
    // FK reads as the platform ladder, which is what whole-event refunds already
    // assume. Org tiers therefore do not reach event seats — a documented
    // limitation, not an oversight.
    appointment = await tx.appointment.create({
      data: {
        appointmentType: AppointmentsType.WEBINAR,
        webinarId: webinar.id,
        organizationId: plan.organizationId ?? null,
      },
      include: {
        occurrences: true,
        participants: {
          where: seatHoldingParticipant(new Date()),
          select: { userId: true },
        },
      },
    });
  }

  // Seat the user on the webinar's appointment.
  // Webinar participants attend the entire session on the consultant's
  // occurrences; the seat is one participant row (#1554), never a new row.
  if (appointment && appointment.occurrences.length > 0) {
    // #1852 — the seat carries its OWN payer org, not the host's: one
    // webinar can seat B2C attendees and members of several orgs, and each
    // org sees, pays for and reports on only its own seats.
    priorSeat = await findPriorSeatPayment(tx, userId, appointment.id);
    // Sales close when the session starts. The cutoff and the hold share one instant, taken at the
    // seat write; a seat held before the start and paid inside its hold is honoured at capture.
    sessionStartsAt = await webinarSessionStartsAt(tx, appointment.id);
    heldAt = new Date();
    assertWebinarNotStarted(sessionStartsAt, heldAt);
    await recordParticipants(
      tx,
      appointment.id,
      [{ userId, role: "LEARNER" }],
      {
        holdStartedAt: heldAt,
        status: _skipPayment ? "CONFIRMED" : "HELD",
        organizationId: payerOrganizationId,
        seatRegistration: seatRegistrationFor(priorSeat, userId, "WEBINAR"),
      },
    );
    // #1780 row 2 — the seat keeps the refund window it was sold under.
    await stampRecordedSeat(tx, {
      appointmentId: appointment.id,
      userId,
      status: _skipPayment ? "CONFIRMED" : "HELD",
      kind: "WEBINAR",
      data: { refundWindowHours: plan.refundWindowHours },
    });
  }

  return {
    appointment,
    plan,
    amount: plan.pricePaise,
    priorSeat,
    heldAt,
    sessionStartsAt,
  };
}

/**
 * The start of the webinar's first live session, from a direct occurrence read inside the caller's
 * transaction: a `join`-nested read can return it shifted on a session whose time zone is not UTC.
 */
export async function webinarSessionStartsAt(
  tx: Tx,
  appointmentId: string,
): Promise<Date | null> {
  const first = await tx.appointmentOccurrence.findFirst({
    where: { appointmentId, ...liveOccurrenceWhere },
    orderBy: { startsAt: "asc" },
    select: { startsAt: true },
  });
  return first?.startsAt ?? null;
}
