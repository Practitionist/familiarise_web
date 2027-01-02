// The validate routes' last word: the manual allocator's own checks, nothing
// written. The per-time findings beside it only say which time is the problem.

import { NextResponse } from "next/server";
import type { RequestDeadline } from "@/lib/api/request-budget";
import { intervalStartsOf } from "@/lib/appointments/occurrences";
import { allocate } from "@/lib/booking/allocation";
import { CONFLICT_WITH } from "@/lib/booking/validate-conflict-view";
import prisma from "@/lib/prisma";
import { describeViewerZone } from "@/lib/time/viewer-zone";
import type {
  AllocationResult,
  EventType,
  SlotConflictResult,
} from "@/utils/scheduling-engine/types";

/** The times a caller asked about, as the 30-minute starts a save would place. */
export interface PickedTimes {
  eventType: EventType;
  eventId: string;
  /** As the caller sent them. */
  asked: string[];
  /** Every 30-minute start behind them. */
  starts: string[];
  /** The request's own stored times: a save confirms them, however many they are. */
  stored: boolean;
  /** The client's open proposal these times are, which an accept would answer. */
  proposalId?: string;
}

const msOf = (iso: string) => new Date(iso).getTime();
const secondsOf = (iso: string) => new Date(iso).toISOString().slice(0, 19);

/**
 * Reads what the asked times stand for. A 1:1 request is confirmed from its
 * session starts, so each stored one is checked for its whole length.
 */
export async function readPickedTimes(
  eventType: EventType,
  eventId: string,
  asked: string[],
): Promise<PickedTimes> {
  const picked = { eventType, eventId, asked, starts: asked, stored: false };
  if (eventType !== "consultation" && eventType !== "mentorship") return picked;
  const booking = await prisma.appointment.findFirst({
    relationLoadStrategy: "join",
    where: { [`${eventType}Id`]: eventId, deletedAt: null },
    select: {
      occurrences: {
        where: {
          isTentative: true,
          deletedAt: null,
          completionStatus: { in: ["SCHEDULED", "UNVERIFIED"] },
        },
        select: { startsAt: true, endsAt: true },
      },
      rescheduleRequests: {
        where: {
          status: "PENDING_REVIEW",
          initiatorRole: "LEARNER",
          expiresAt: { gt: new Date() },
        },
        select: { id: true, proposedTimes: { select: { startsAt: true } } },
      },
    },
  });
  if (!booking) return picked;

  const askedMs = new Set(asked.map(msOf));
  const proposal = booking.rescheduleRequests.find(
    ({ proposedTimes }) =>
      proposedTimes.length === askedMs.size &&
      proposedTimes.every((time) => askedMs.has(time.startsAt.getTime())),
  );
  if (proposal) return { ...picked, proposalId: proposal.id };

  const sessions = booking.occurrences
    .map((row) => intervalStartsOf(row))
    .filter(([start]) => askedMs.has(start.getTime()));
  const covered = new Set(sessions.flat().map((start) => start.getTime()));
  if (![...askedMs].every((ms) => covered.has(ms))) return picked;
  return {
    ...picked,
    stored: true,
    starts: [...covered]
      .sort((a, b) => a - b)
      .map((ms) => new Date(ms).toISOString()),
  };
}

/** The asked time a 30-minute start belongs to: itself, else the nearest one before it. */
function askedTimeOf(startIso: string, asked: readonly string[]): string {
  const start = msOf(startIso);
  return (
    asked
      .filter((iso) => msOf(iso) <= start)
      .sort((a, b) => msOf(b) - msOf(a))[0] ?? startIso
  );
}

/** Per-time findings on the times as they were asked about, one per time. */
function onAskedTimes<T extends { slot: string }>(
  entries: readonly T[],
  asked: readonly string[],
): T[] {
  const bySlot = new Map<string, T>();
  for (const entry of entries) {
    const slot = secondsOf(askedTimeOf(`${entry.slot}Z`, asked));
    if (!bySlot.has(slot)) bySlot.set(slot, { ...entry, slot });
  }
  return [...bySlot.values()];
}

/** Whether the allocator never reached a verdict: a held lock, an outage, or no time left. */
const undecided = (result: AllocationResult): boolean =>
  result.errorCode === "LOCK_CONTENTION" ||
  result.errorCode === "EVENT_CHECKOUT_BUSY" ||
  (result.httpStatus ?? 500) >= 500;

/**
 * The route's 200 body data: the per-time findings settled by the allocator's
 * check-only run. A run that reached no verdict is a retryable response.
 */
export async function settleWithAllocator<T extends SlotConflictResult>(
  picked: PickedTimes,
  perTime: T,
  deadline: RequestDeadline,
  asker: { id: string; timezone?: string | null },
): Promise<{ data: T } | { response: NextResponse }> {
  const result = await allocate({
    eventType: picked.eventType,
    eventId: picked.eventId,
    mode: "manual",
    slots: picked.starts,
    checkOnly: true,
    allowPartial: picked.stored,
    excludeRescheduleRequestId: picked.proposalId,
    deadline,
    actorUserId: asker.id,
    viewer: describeViewerZone({ userTimezone: asker.timezone ?? null }),
  });
  if (!result.success && undecided(result)) {
    const held = result.httpStatus === 409;
    return {
      response: NextResponse.json(
        {
          error:
            held && result.error
              ? result.error
              : "Couldn't check these times. Try again in a moment.",
          errorCode: result.errorCode,
        },
        { status: held ? 503 : (result.httpStatus ?? 500) },
      ),
    };
  }

  const { asked } = picked;
  const outsideAvailability = onAskedTimes(perTime.outsideAvailability, asked);
  const free = (busy: readonly { slot: string }[]) => {
    const named = new Set(busy.map(({ slot }) => slot));
    return asked.filter((iso) => !named.has(secondsOf(iso)));
  };
  if (result.success) {
    return {
      data: {
        ...perTime,
        conflicts: [],
        tooSoon: [],
        outsideAvailability,
        validSlots: free(outsideAvailability),
        refusal: null,
      },
    };
  }

  const taken =
    result.errorCode === "COHOST_OUTSIDE_HOURS"
      ? []
      : (result.takenSlotStarts ?? []);
  const conflicts = onAskedTimes(
    [
      ...perTime.conflicts,
      ...taken.map((iso) => ({
        slot: secondsOf(iso),
        existingAppointment: {
          type: "Booking",
          with: CONFLICT_WITH.other,
          time: iso,
        },
      })),
    ],
    asked,
  );
  const tooSoon = onAskedTimes(perTime.tooSoon ?? [], asked);
  const named = [...conflicts, ...tooSoon, ...outsideAvailability];
  return {
    data: {
      ...perTime,
      conflicts,
      tooSoon,
      outsideAvailability,
      // A refusal no time is named for refuses them all.
      validSlots:
        named.length > 0 && perTime.validSlots.length > 0 ? free(named) : [],
      refusal: {
        message: result.error ?? "These times can't be booked.",
        errorCode: result.errorCode ?? "VALIDATION_ERROR",
      },
    },
  };
}
