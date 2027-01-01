import prisma from "@/lib/prisma";
import type { leaveEventSeat } from "@/lib/booking/seat-leave";
import {
  assertBoundedRefund,
  lockStaffRefunds,
} from "@/lib/support/money-policy";
import { SEAT_REMOVAL_ACTION } from "@/lib/support/staff-refund-limits";
import { recordOpsAction, type OpsActor } from "./ops-action-log";
import { NO_REASON_GIVEN } from "./ops-reason";
import { readCommittedRefunds, refundCharges } from "./session-refund-charges";
import {
  inDecisionWords,
  moneyActorOf,
  refundTotalPaise,
} from "./staff-refund-reservation";

type AuthorizeRefund = NonNullable<
  Parameters<typeof leaveEventSeat>[0]["authorizeRefund"]
>;

/**
 * Removes an attendee inside a STAFF member's refund limits: the refund the release owes is judged, and its reserving
 * audit row written, in the release's own transaction, so a refusal releases nothing. Any other remover is not held.
 */
export async function removeWithinStaffLimit<T>(
  actor: OpsActor,
  event: { webinarId: string } | { classId: string },
  remove: (authorizeRefund?: AuthorizeRefund) => Promise<T>,
): Promise<T> {
  if (actor.role !== "STAFF") return remove();
  const booking = await prisma.appointment.findFirst({
    where: event,
    select: { id: true },
  });
  // No booking, no seat to refund.
  if (!booking) return remove();
  const staff = moneyActorOf(actor);
  const release = await lockStaffRefunds(staff, booking.id);
  try {
    return await remove(async (tx, refund) => {
      const { paymentId, participantId, amountPaise } = refund;
      const committed = await readCommittedRefunds(tx, paymentId);
      const charges = await refundCharges(
        tx,
        { paymentId, newPaise: amountPaise, pays: "all" },
        { on: committed },
      );
      await assertBoundedRefund(tx, staff, charges).catch((error: unknown) => {
        throw inDecisionWords(error);
      });
      await recordOpsAction(tx, {
        actorUserId: actor.userId,
        actorRole: actor.role,
        surface: "appointments.cancelForPlatform",
        action: SEAT_REMOVAL_ACTION,
        targetKind: "AppointmentParticipant",
        targetId: participantId,
        reason: NO_REASON_GIVEN,
        after: { paymentId, reservedPaise: refundTotalPaise(charges) },
      });
    });
  } finally {
    // The row commits with the release, so nothing is left uncounted.
    await release();
  }
}
