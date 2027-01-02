// Seats a learner on the class wrapper, priced for the sessions left.

import { seatHoldingParticipant } from "@/utils/scheduling-engine/occupancyPolicy";
import { recordParticipants } from "@/lib/booking/participants";
import type { Tx } from "@/lib/prisma";
import type { CheckoutInput } from "@/schemas/checkout";
import { isUserEnrolled } from "@/lib/payments/utils/participants";
import { getClassCapacity } from "@/lib/events/capacity";
import { resolveCheckoutCancellationPolicyId } from "@/lib/payments/operations/cancellation-policy-store";
import {
  CLASS_SESSIONS_SHOWN_CHANGED_MESSAGE,
  classPriceChangedMessage,
  classEnrolmentFrom,
  classSessionsSold,
  sameSessionNumbers,
} from "@/lib/booking/class-enrolment";
import {
  assertEventPublished,
  BookingRuleError,
} from "@/lib/booking/booking-rule-error";
import {
  assertClassEnrolmentOpen,
  alreadyHeldSeatError,
  findPriorSeatPayment,
  seatRegistrationFor,
  stampRecordedSeat,
} from "@/lib/payments/checkout/seats";

/** A new seat is sold exactly the session numbers the buyer's page showed. */
export function assertSessionsShownOnSale(
  shown: readonly number[] | undefined,
  onSale: readonly number[],
): void {
  if (sameSessionNumbers(shown, onSale)) return;
  throw new BookingRuleError(
    "CLASS_PRICE_CHANGED",
    CLASS_SESSIONS_SHOWN_CHANGED_MESSAGE,
  );
}

export async function handleClassCheckout(
  tx: Tx,
  data: CheckoutInput,
  userId: string,
  _skipPayment: boolean,
  /** #1819 — the sessions the quote priced; null skips the stale-quote check. */
  quotedSessions: number | null = null,
  /** #1852 — the org whose money paid for this seat; null for a personal purchase. */
  payerOrganizationId: string | null = null,
) {
  const classInstance = await tx.class.findUnique({
    where: { id: data.eventId },
    // One joined statement inside the Serializable commit, not one per relation.
    relationLoadStrategy: "join",
    include: {
      classPlan: {
        include: { expertProfile: true },
      },
      appointment: {
        include: {
          // A RESCHEDULED row is a planned session awaiting its new time, so
          // it still counts toward "fully scheduled" and the engagement
          // meter; only a cancelled or deleted one is gone (#1554).
          occurrences: {
            where: {
              deletedAt: null,
              completionStatus: { not: "CANCELLED" },
            },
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

  if (!classInstance) {
    throw new Error("Class not found");
  }
  assertEventPublished(classInstance.status, "This class");

  const plan = classInstance.classPlan;
  const expertUserId = plan.expertProfile?.userId;
  // #1554 — one wrapper per class; its live occurrences are the sessions.
  const wrapper = classInstance.appointment;
  const sessions = wrapper?.occurrences ?? [];

  const capacity = getClassCapacity({
    classInstance,
    plan,
    excludeUserIds: expertUserId ? [expertUserId] : [],
  });

  if (capacity.isFull) {
    // #1757 — a coded refusal (EVENT_FULL, 409), not a fault.
    throw Object.assign(new Error("Class is full"), {
      httpStatus: 409,
      code: "EVENT_FULL",
    });
  }

  // H5 FIX: Validate class hasn't already ended (all sessions past).
  // Similar to webinar validation — prevents booking a class whose last session is over.
  const lastSession = sessions[sessions.length - 1];
  if (lastSession && lastSession.endsAt < new Date()) {
    throw new Error(
      "This class has already ended. It can no longer accept enrollments.",
    );
  }

  // Check if user is already enrolled - OPT-2: Use extracted utility
  if (isUserEnrolled(wrapper, userId)) {
    throw alreadyHeldSeatError("CLASS");
  }

  if (!wrapper) {
    throw new Error("No class sessions found");
  }

  // Read before the revive, which would make a left seat look held again.
  const priorSeat = await findPriorSeatPayment(tx, userId, wrapper.id);
  // Re-derived at commit over the quote's rows, misses included: a session that
  // started since the quote re-prices the order, and a session number no row
  // placed refuses it. The enrolment and the hold share one instant.
  const sessionRows = await tx.appointmentOccurrence.findMany({
    where: { appointmentId: wrapper.id, deletedAt: null },
    select: {
      id: true,
      ordinal: true,
      startsAt: true,
      completionStatus: true,
      hostCancelledAt: true,
      voidedAt: true,
      seatsSettledAt: true,
      outcome: true,
      outcomeConfirmedAt: true,
    },
  });
  const heldAt = new Date();
  const enrolment = assertClassEnrolmentOpen(
    classEnrolmentFrom({
      pricePaise: plan.pricePaise,
      N: plan.totalSessions,
      lateJoinUntilSession: plan.lateJoinUntilSession,
      sessions: sessionRows,
      now: heldAt,
    }),
  );
  // The price was quoted for this many sessions earlier in the request.
  if (quotedSessions !== null && enrolment.remaining !== quotedSessions) {
    throw new BookingRuleError(
      "CLASS_PRICE_CHANGED",
      classPriceChangedMessage(sessionRows, heldAt),
    );
  }
  const sessionsSold = [...new Set(enrolment.soldOrdinals)];
  if (sessionsSold.length !== enrolment.remaining) {
    throw new Error(
      `Class ${data.eventId}: sold ${enrolment.remaining} sessions but numbered ${sessionsSold.length}`,
    );
  }
  // A make-up keeps its session's number, so it changes nothing here.
  assertSessionsShownOnSale(data.classSessionsShown, sessionsSold);

  // Class participants attend every session on the expert's occurrences;
  // the seat is one participant row on the wrapper (#1554), never new rows.
  // #1852 — the seat carries its own payer org (see handleWebinarCheckout).
  await recordParticipants(tx, wrapper.id, [{ userId, role: "LEARNER" }], {
    holdStartedAt: heldAt,
    status: _skipPayment ? "CONFIRMED" : "HELD",
    organizationId: payerOrganizationId,
    seatRegistration: seatRegistrationFor(priorSeat, userId, "CLASS"),
  });
  // The seat keeps the sessions it was sold, by number and count, and the platform
  // ladder its leave is priced on, in one write; every refund reader reads these.
  const cancellationPolicyId = await resolveCheckoutCancellationPolicyId(tx, {
    organizationId: null,
  });
  await stampRecordedSeat(tx, {
    appointmentId: wrapper.id,
    userId,
    status: _skipPayment ? "CONFIRMED" : "HELD",
    kind: "CLASS",
    data: {
      sessionsPurchased: enrolment.remaining,
      sessionsSold,
      cancellationPolicyId,
    },
  });

  // The rows the seat was sold, an owed miss standing for its make-up.
  const boughtSessions = classSessionsSold(sessionRows, heldAt).sold.slice(
    -enrolment.remaining,
  );

  return {
    appointment: wrapper,
    plan,
    amount: enrolment.basePaise,
    sessionsPurchased: enrolment.remaining,
    slotsLinked: sessions.length,
    engagementsConsumed: boughtSessions.length,
    engagementIds: boughtSessions.map((session) => session.id),
    priorSeat,
    heldAt,
  };
}
