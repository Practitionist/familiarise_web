// Approving a paid request confirms the times it already holds, and a new order
// for a lapsed one holds them again: both only while no other occupying row has
// landed on either calendar.

import prisma, { type Tx } from "@/lib/prisma";
import { SCHEDULING_INTERVAL_MS } from "@/lib/appointments/occurrences";
import { liveParticipant } from "@/lib/booking/participants";
import { BookingRuleError } from "@/lib/booking/booking-rule-error";
import {
  HostTimeHeldError,
  hostBatchEntries,
  lockHostBatchInTx,
  withHostSlotBatch,
} from "@/lib/booking/host-slot-batch";
import { ScheduleValidationService } from "@/utils/scheduling-engine/ScheduleValidationService";

/** Party-neutral: the other booking may be the learner's own, with someone else. */
export const HELD_TIME_TAKEN =
  "Another booking now holds this time. Decline this request or propose a new time.";

export async function assertHeldTimesStillFree(
  tx: Tx,
  appointmentId: string,
): Promise<void> {
  const appointment = await tx.appointment.findUnique({
    where: { id: appointmentId },
    select: {
      participants: {
        where: liveParticipant(),
        select: { userId: true, role: true },
      },
      occurrences: {
        where: { completionStatus: "SCHEDULED", deletedAt: null },
        select: { startsAt: true, endsAt: true, expertProfileId: true },
      },
    },
  });
  const host = appointment?.participants.find((p) => p.role === "EXPERT");
  if (!appointment || !host) return;
  const learner = appointment.participants.find((p) => p.role === "LEARNER");
  const slots = appointment.occurrences.flatMap((o) => {
    const starts: Date[] = [];
    for (
      let t = o.startsAt.getTime();
      t < o.endsAt.getTime();
      t += SCHEDULING_INTERVAL_MS
    ) {
      starts.push(new Date(t));
    }
    return starts;
  });
  if (slots.length === 0) return;
  const recheck = await new ScheduleValidationService(tx).revalidateConflicts(
    slots,
    host.userId,
    [appointmentId],
    learner?.userId,
    undefined,
    appointment.occurrences[0]?.expertProfileId ?? undefined,
  );
  if (!recheck.isValid) {
    throw new BookingRuleError("SCHEDULE_CONFLICT", HELD_TIME_TAKEN);
  }
}

/**
 * Runs `write` so that a request whose hold lapsed takes its times again only
 * while they are free. `write` calls `reclaim` first in its transaction: the
 * time locks of both calendars, then the re-check. A time taken, or being
 * booked right now, is the same SCHEDULE_CONFLICT.
 */
export async function withHeldTimesReclaimed<T>(
  appointmentId: string,
  buyer: { userId: string; expertProfileId: string | null },
  write: (reclaim: (tx: Tx) => Promise<void>) => Promise<T>,
): Promise<T> {
  const held = await prisma.appointmentOccurrence.findMany({
    where: { appointmentId, completionStatus: "SCHEDULED", deletedAt: null },
    select: { startsAt: true, endsAt: true, expertProfileId: true },
  });
  const profileIds = [
    ...held.map((o) => o.expertProfileId),
    buyer.expertProfileId,
  ].filter((id): id is string => id !== null);
  const entries = hostBatchEntries(profileIds, held);
  try {
    return await withHostSlotBatch(entries, () =>
      write(async (tx) => {
        await lockHostBatchInTx(
          tx,
          entries,
          held.map(({ startsAt, endsAt }) => ({
            userId: buyer.userId,
            startsAt,
            endsAt,
          })),
        );
        await assertHeldTimesStillFree(tx, appointmentId);
      }),
    );
  } catch (error) {
    if (error instanceof HostTimeHeldError) {
      throw new BookingRuleError("SCHEDULE_CONFLICT", HELD_TIME_TAKEN);
    }
    throw error;
  }
}
