import { findLearnerClashes } from "@/lib/payments/checkout/occupancy-validate";
import { seatSessionsToClear } from "@/lib/payments/checkout/seat-sessions";
import prisma from "@/lib/prisma";
import type { CheckoutInput } from "@/schemas/checkout";

/** A time on sale, and the buyer's own session that overlaps it. */
export interface BuyerClash {
  startsAt: Date;
  endsAt: Date;
  own: { appointmentId: string; startsAt: Date; endsAt: Date };
}

type Window = { startsAt: Date; endsAt: Date };

/** The buyer's own sessions over these windows, for a page to show. It refuses nothing: the commit does. */
export async function clashesOver(
  userId: string,
  windows: readonly Window[],
  selfHoldAppointmentIds: string[],
): Promise<BuyerClash[]> {
  const clashes = await findLearnerClashes(prisma, {
    userId,
    windows,
    selfHoldAppointmentIds,
  });
  return clashes.map(({ window, own }) => ({
    startsAt: window.startsAt,
    endsAt: window.endsAt,
    own,
  }));
}

/**
 * What checkout would refuse this buyer over their own calendar, read before
 * they confirm: a 1:1's one time, or the sessions a webinar or class seat
 * bought now is sold. A mentorship has no time at checkout.
 */
export async function readBuyerClashes(
  userId: string,
  item: CheckoutInput,
): Promise<BuyerClash[]> {
  if (item.appointmentType === "CONSULTATION") {
    if (!item.startsAt || !item.endsAt) return [];
    // Their own unpaid order for this plan is what they came to finish.
    const own = await prisma.appointment.findMany({
      where: {
        consultation: { consultationPlanId: item.planId },
        payments: {
          some: { userId, paymentStatus: "PENDING", deletedAt: null },
        },
      },
      select: { id: true },
    });
    return clashesOver(
      userId,
      [{ startsAt: new Date(item.startsAt), endsAt: new Date(item.endsAt) }],
      own.map(({ id }) => id),
    );
  }
  if (
    !item.eventId ||
    (item.appointmentType !== "WEBINAR" && item.appointmentType !== "CLASS")
  ) {
    return [];
  }
  const event = await prisma.appointment.findFirst({
    where:
      item.appointmentType === "WEBINAR"
        ? { webinarId: item.eventId }
        : { classId: item.eventId },
    select: {
      id: true,
      occurrences: {
        orderBy: { startsAt: "asc" },
        select: {
          ordinal: true,
          startsAt: true,
          endsAt: true,
          completionStatus: true,
          deletedAt: true,
          hostCancelledAt: true,
          voidedAt: true,
          seatsSettledAt: true,
          outcome: true,
          outcomeConfirmedAt: true,
        },
      },
    },
  });
  if (!event) return [];
  return clashesOver(
    userId,
    seatSessionsToClear(event.occurrences, new Date()),
    [event.id],
  );
}
