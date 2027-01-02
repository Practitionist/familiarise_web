// Frees the rows a re-plan or a reschedule replaces and keeps the appointment, so its id outlives every plan.

import { liveLearnerSeat } from "@/lib/booking/participants";
import { transitionOccurrenceCompletion } from "@/lib/booking/transitions";
import type { Tx } from "@/lib/prisma";
import { Prisma } from "@prisma/client";
import {
  EventType,
  isReleasedForReschedule,
} from "@/utils/scheduling-engine/types";
import type { FreedWindow } from "@/lib/booking/class-series";
import { TWENTY_FOUR_HOURS_IN_MS } from "@/utils/scheduling-engine/slotTimeUtils";
import { isVoidRequestRow } from "@/lib/booking/allocation/counts";
import { AllocationConflictError } from "@/utils/scheduling-engine/errors";

/**
 * Delete existing appointments for an event
 *
 * @param onlyTentative - If true, only delete RELEASED AppointmentOccurrence records
 *                        (tentative + RESCHEDULED + live), preserving confirmed slots,
 *                        fresh tentative holds and their parent appointments.
 *                        The appointment is kept. This is used for reschedules.
 * @param preservePastSlots - If true (and onlyTentative is false), only delete future slots,
 *                            preserving past confirmed slots and their Meeting records.
 *                            Used for in-progress reallocation of classes/subscriptions.
 * @returns preservedSlotCount - Number of past slots that were preserved.
 * @returns enrolledUserIds - The learners seated on the freed rows (for
 *   reconnection); never the host or a collaborator.
 * @returns deletedAppointmentIds - AE-4: appointment ids whose tentative slots
 *   were freed (partial reschedule path), so callers can refresh those slots.
 * @returns freedOrdinals - #1554: the ordinals of the occurrence rows this
 *   call deleted, in start order, so their replacements inherit them.
 */
export async function deleteExistingAppointments(
  tx: Tx,
  eventType: EventType,
  eventId: string,
  onlyTentative: boolean = false,
  preservePastSlots: boolean = false,
): Promise<{
  preservedSlotCount: number;
  enrolledUserIds: string[];
  deletedAppointmentIds: string[];
  freedOrdinals: number[];
  freedWindows: FreedWindow[];
  // The kept appointment of a consultation or webinar, which the caller must
  // reuse: its @unique event FK is still taken, so a fresh create would P2002.
  reusableAppointmentId?: string;
}> {
  const relationField = eventType;
  const whereClause = {
    [`${relationField}Id`]: eventId,
  } as Prisma.AppointmentWhereInput;
  // Set for a consultation's or webinar's kept appointment.
  let reusableAppointmentId: string | undefined;

  if (onlyTentative) {
    // Find appointments with tentative slots for this event
    const appointments = await tx.appointment.findMany({
      where: whereClause,
      include: {
        // Live learner seats only, to re-seat on the replacement
        // appointments. The host's row and staff rows are never carried.
        participants: { where: liveLearnerSeat(), select: { userId: true } },
        occurrences: {
          include: {
            meeting: { select: { id: true } },
            _count: { select: { incidentRemedies: true } },
          },
        },
      },
    });

    // AE-4 — record which appointments had tentative slots freed here (ids
    // captured from the pre-fetched rows, before the deleteMany runs).
    const deletedAppointmentIds: string[] = [];
    // The learners seated on the appointments being emptied. A group event's
    // enrolment lives only on AppointmentParticipant and createAppointments
    // seats just the expert, so reconnectEnrolledUsers re-seats these.
    const enrolledUserIdSet = new Set<string>();
    const freed: { ordinal: number; startsAt: Date; endsAt: Date }[] = [];
    for (const appointment of appointments) {
      // Released rows only: a reschedule frees what it released, never a
      // fresh request's tentative holds or crud-with-plan placeholders that
      // happen to coexist on the same event.
      const released = appointment.occurrences.filter(isReleasedForReschedule);
      const hasTentative = released.length > 0;

      if (hasTentative) {
        deletedAppointmentIds.push(appointment.id);
        for (const slot of released) {
          freed.push(slot);
        }
        for (const seat of appointment.participants) {
          enrolledUserIdSet.add(seat.userId);
        }
        // Delete only released slots using a direct query (not stale IDs).
        // The WHERE mirrors isReleasedForReschedule: tentative +
        // RESCHEDULED + live.
        await tx.appointmentOccurrence.deleteMany({
          where: {
            appointmentId: appointment.id,
            isTentative: true,
            completionStatus: "RESCHEDULED",
            deletedAt: null,
            meeting: { is: null },
            incidentRemedies: { none: {} },
          },
        });
        // A session whose room was opened, or that carries a remedy, stays as
        // history: its Meeting row is what the room's call is ended from.
        const keptAsHistory = released.filter(
          (slot) => slot.meeting || (slot._count?.incidentRemedies ?? 0) > 0,
        );
        if (keptAsHistory.length > 0) {
          await transitionOccurrenceCompletion(tx, {
            where: { id: { in: keptAsHistory.map((slot) => slot.id) } },
            to: "CANCELLED",
            fromIn: ["RESCHEDULED"],
            data: { deletedAt: new Date() },
          });
        }

        // The booking stays, paid or free, so its id and move history outlive
        // the move. Emptied, it drops the replaced batch's key as a re-plan does.
        const hasRemaining = appointment.occurrences.some(
          (slot) => !slot.deletedAt && !isReleasedForReschedule(slot),
        );
        if (!hasRemaining) {
          await clearReplacedBatchKey(tx, appointment.id);
        }
        // A 1:1's @unique event FK is still taken, so the caller must reuse it.
        if (eventType === "consultation" || eventType === "webinar") {
          reusableAppointmentId = appointment.id;
        }
      }
    }
    return {
      preservedSlotCount: 0,
      enrolledUserIds: Array.from(enrolledUserIdSet),
      deletedAppointmentIds,
      freedOrdinals: ordinalsInStartOrder(freed),
      freedWindows: windowsOf(freed),
      reusableAppointmentId,
    };
  } else if (preservePastSlots) {
    // In-progress re-plan: only future sessions are freed. The appointment stays:
    // this arm runs only for one that holds a delivered session.
    const now = new Date();
    const appointments = await tx.appointment.findMany({
      where: whereClause,
      include: {
        // Live learner seats only, to re-seat on the replacement
        // appointments. The host's row and staff rows are never carried.
        participants: { where: liveLearnerSeat(), select: { userId: true } },
        occurrences: {
          include: {
            meeting: { select: { id: true, endedAt: true } },
            // An incident remedy restricts its session's delete.
            _count: { select: { incidentRemedies: true } },
          },
        },
      },
    });

    let preservedSlotCount = 0;
    const enrolledUserIdSet = new Set<string>();
    const freed: { ordinal: number; startsAt: Date; endsAt: Date }[] = [];
    const imminentCutoff = new Date(now.getTime() + TWENTY_FOUR_HOURS_IN_MS);

    for (const appointment of appointments) {
      const pastSlots = appointment.occurrences.filter(
        (slot) => new Date(slot.endsAt) <= now,
      );
      const futureSlots = appointment.occurrences.filter(
        (slot) => new Date(slot.endsAt) > now,
      );

      // Guard: preserve slots that are imminent (<24h) or have active sessions
      const protectedFutureSlots = futureSlots.filter(
        (slot) =>
          new Date(slot.startsAt) < imminentCutoff ||
          (slot.meeting && !slot.meeting.endedAt) ||
          slot._count.incidentRemedies > 0,
      );
      const deletableFutureSlots = futureSlots.filter(
        (slot) =>
          new Date(slot.startsAt) >= imminentCutoff &&
          (!slot.meeting || slot.meeting.endedAt !== null) &&
          slot._count.incidentRemedies === 0,
      );

      preservedSlotCount += pastSlots.length + protectedFutureSlots.length;

      // The learners seated on the sessions being freed.
      if (deletableFutureSlots.length > 0) {
        for (const seat of appointment.participants) {
          enrolledUserIdSet.add(seat.userId);
        }
      }

      if (deletableFutureSlots.length > 0) {
        freed.push(...deletableFutureSlots);
        await tx.appointmentOccurrence.deleteMany({
          where: {
            appointmentId: appointment.id,
            id: { in: deletableFutureSlots.map((s) => s.id) },
          },
        });
      }
    }

    return {
      preservedSlotCount,
      enrolledUserIds: Array.from(enrolledUserIdSet),
      // AE-4 — in-progress path frees future slots, not tentative ones; the
      // freed-id contract is scoped to the partial-reschedule case.
      deletedAppointmentIds: [],
      freedOrdinals: ordinalsInStartOrder(freed),
      freedWindows: windowsOf(freed),
      // #898 — only class/subscription (1:N) reach this branch; no 1:1 reuse.
      reusableAppointmentId,
    };
  } else {
    // Full re-plan: every appointment is kept with its seats, and only its
    // replaceable sessions are freed.
    const existingAppointments = await tx.appointment.findMany({
      where: whereClause,
      include: {
        // Live learner seats only, to re-seat on the replacement
        // appointments. The host's row and staff rows are never carried.
        participants: { where: liveLearnerSeat(), select: { userId: true } },
        // meeting rides along so held-session slots can be preserved
        // (#1169 PR 1 — deleting them cascades Meeting → Recording).
        occurrences: {
          include: {
            meeting: { select: { id: true } },
            // An incident remedy cascades with its session; such a row is
            // never deleted (see the refusal below).
            _count: { select: { incidentRemedies: true } },
          },
        },
        _count: { select: { payments: true } },
      },
    });

    // Every learner seated before the strip; reconnectEnrolledUsers (called by
    // the allocator on a non-empty result) re-seats them.
    const enrolledUserIdSet = new Set<string>();
    for (const appointment of existingAppointments) {
      for (const seat of appointment.participants) {
        enrolledUserIdSet.add(seat.userId);
      }
    }
    // Every replaceable sessionless row below is deleted; a held-session or
    // completed/past history row survives and keeps its ordinal.
    const now = new Date();
    const isProtectedSessionlessSlot = (
      slot: (typeof existingAppointments)[number]["occurrences"][number],
    ): boolean =>
      slot.completionStatus === "COMPLETED" ||
      (slot.completionStatus !== undefined &&
        !slot.isTentative &&
        new Date(slot.endsAt) <= now);
    // Tombstoned and cancelled rows hold no time; they are history the
    // re-plan keeps, never rows it deletes or frees.
    const isReplaceable = (
      slot: (typeof existingAppointments)[number]["occurrences"][number],
    ): boolean =>
      slot.meeting === null &&
      !isProtectedSessionlessSlot(slot) &&
      !isVoidRequestRow(slot);
    const freed = existingAppointments.flatMap((appointment) =>
      appointment.occurrences.filter(isReplaceable),
    );
    // Until the busy-time ledger replaces this hard delete: a session that
    // carries an incident remedy is never deleted under it.
    if (freed.some((slot) => (slot._count?.incidentRemedies ?? 0) > 0)) {
      throw new AllocationConflictError(
        "A session in this booking has a platform-incident remedy attached. Settle the remedy before re-planning these sessions.",
        "SESSION_HAS_REMEDY",
      );
    }

    await Promise.all(
      existingAppointments.map(async (appointment) => {
        // #1169 PR 1 & #1692 Item 6 — a slot whose Meeting already happened
        // or that is already COMPLETED / in the past is history, not
        // availability: deleting it cascades Meeting → Recording or destroys
        // completed occurrence history. Preserve the appointment and every
        // held/completed/past slot; only replaceable future sessionless slots
        // are freed.
        const hasHeldSession = appointment.occurrences.some(
          (slot) => slot.meeting !== null,
        );
        const hasProtectedSessionless = appointment.occurrences.some(
          isProtectedSessionlessSlot,
        );
        const hasVoidHistory = appointment.occurrences.some(isVoidRequestRow);
        const occurrenceDeleteWhere: Prisma.AppointmentOccurrenceWhereInput =
          hasProtectedSessionless
            ? {
                appointmentId: appointment.id,
                meeting: { is: null },
                deletedAt: null,
                endsAt: { gt: now },
                completionStatus: { notIn: ["COMPLETED", "CANCELLED"] },
              }
            : {
                appointmentId: appointment.id,
                meeting: { is: null },
                deletedAt: null,
                completionStatus: { not: "CANCELLED" },
              };
        // The appointment always stays, so every link to its id still
        // resolves. A consultation or webinar hands it back for reuse.
        if (eventType === "consultation" || eventType === "webinar") {
          reusableAppointmentId = appointment.id;
        }
        // Keeping nothing of the replaced plan, the appointment drops that plan's
        // batch key: the new batch stamps its own, and its double submit replays.
        if (
          (appointment._count?.payments ?? 0) === 0 &&
          !hasHeldSession &&
          !hasProtectedSessionless &&
          !hasVoidHistory
        ) {
          await clearReplacedBatchKey(tx, appointment.id);
        }
        return tx.appointmentOccurrence.deleteMany({
          where: occurrenceDeleteWhere,
        });
      }),
    );
    return {
      preservedSlotCount: 0,
      enrolledUserIds: Array.from(enrolledUserIdSet),
      deletedAppointmentIds: [],
      freedOrdinals: ordinalsInStartOrder(freed),
      freedWindows: windowsOf(freed),
      reusableAppointmentId,
    };
  }
}

/** Lets the next batch stamp its own key on a kept appointment, unless a payment points at it. */
async function clearReplacedBatchKey(
  tx: Tx,
  appointmentId: string,
): Promise<void> {
  await tx.appointment.updateMany({
    where: { id: appointmentId, payments: { none: {} } },
    data: { allocationIdempotencyKey: null },
  });
}

/** #1780 decision 9 — the times each freed ordinal held before the re-plan. */
export function windowsOf(
  rows: { ordinal: number; startsAt: Date; endsAt: Date }[],
): FreedWindow[] {
  return rows.map((row) => ({
    ordinal: row.ordinal,
    startsAt: new Date(row.startsAt),
    endsAt: new Date(row.endsAt),
  }));
}

/** #1554 — freed ordinals in call order, so call i inherits position i. */
export function ordinalsInStartOrder(
  rows: { ordinal: number; startsAt: Date }[],
): number[] {
  return [...rows]
    .sort(
      (a, b) => new Date(a.startsAt).getTime() - new Date(b.startsAt).getTime(),
    )
    .map((row) => row.ordinal);
}
