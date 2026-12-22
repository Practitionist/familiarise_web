// Refuses times an accepted co-host is committed elsewhere or has not published.

import type { PrismaLike, Tx } from "@/lib/prisma";
import { EventType } from "@/utils/scheduling-engine/types";
import { SCHEDULING_INTERVAL_MS } from "@/lib/appointments/occurrences";
import {
  assertCollaboratorsAvailableForWindows,
  cohostHoursSentence,
  findWindowOutsideCohostHours,
} from "@/lib/collaborators/availability";
import { CohostOutsideHoursError } from "@/utils/scheduling-engine/errors";
import { UTC_ZONE, type ViewerZone } from "@/lib/time/viewer-zone";
import { lockPlanAndCheckBatch } from "@/lib/booking/host-slot-batch";
import { AllocationRaceError } from "@/lib/booking/allocation/slot-batch";

/**
 * The plan row, locked before the allocation reads the team, for the only
 * plans that carry one (webinar and class). A team member whose calendar the
 * slot batch never took is a retryable race, like a lost batch.
 */
export async function lockPlanForAllocation(
  tx: Tx,
  eventType: EventType,
  planId: string | null | undefined,
  batchProfileIds: readonly string[],
): Promise<void> {
  if (eventType !== "webinar" && eventType !== "class") return;
  if (!planId) return;
  const covered = await lockPlanAndCheckBatch(
    tx,
    eventType === "webinar" ? "WEBINAR" : "CLASS",
    planId,
    batchProfileIds,
  );
  if (!covered) throw new AllocationRaceError();
}

/**
 * AE-2 (#784) — refuse to commit these times when an ACCEPTED co-host on a
 * webinar/class plan is already busy. Co-hosts are not slot participants, so
 * neither `occurrence_no_confirmed_overlap` nor the owner-scoped validators see
 * them; only this guard does. No-op for consultations/subscriptions (no
 * collaborators) and for plans with no accepted co-hosts.
 *
 * Contiguous 30-minute atoms are merged back into session windows by the
 * helper, so one query covers a whole class allocation.
 */
export async function assertCollaboratorsFree(
  tx: Tx,
  eventType: EventType,
  planId: string | null | undefined,
  slotStarts: Date[],
  excludeAppointmentIds: string[],
): Promise<void> {
  if (eventType !== "webinar" && eventType !== "class") return;
  if (!planId || slotStarts.length === 0) return;

  await assertCollaboratorsAvailableForWindows(tx, {
    planType: eventType === "webinar" ? "WEBINAR" : "CLASS",
    planId,
    windows: slotStarts.map((startsAt) => ({
      startsAt,
      endsAt: new Date(startsAt.getTime() + SCHEDULING_INTERVAL_MS),
    })),
    excludeAppointmentIds,
  });
}

/**
 * Refuses the first session a co-host's published hours, as they stand now, do
 * not cover whole, naming the co-host and the time. The host's override never
 * reaches here: it waives the host's own hours.
 */
export async function assertInsideCohostHours(
  db: PrismaLike,
  args: {
    eventType: EventType;
    planId: string | null | undefined;
    slotStarts: readonly Date[];
    slotsPerCall: number;
    viewer?: ViewerZone;
    schedulingTimezone?: string;
  },
): Promise<void> {
  const { eventType, planId, slotsPerCall } = args;
  if (eventType !== "webinar" && eventType !== "class") return;
  if (!planId) return;
  const starts = [...args.slotStarts].sort((a, b) => a.getTime() - b.getTime());
  const windows = starts
    .filter((_, i) => i % slotsPerCall === 0)
    .map((startsAt) => ({
      startsAt,
      endsAt: new Date(
        startsAt.getTime() + slotsPerCall * SCHEDULING_INTERVAL_MS,
      ),
    }));
  const closed = await findWindowOutsideCohostHours(db, {
    planType: eventType === "webinar" ? "WEBINAR" : "CLASS",
    planId,
    windows,
  });
  if (!closed) return;
  const viewer = args.viewer ?? {
    zone: args.schedulingTimezone ?? UTC_ZONE,
    own: false,
  };
  throw new CohostOutsideHoursError(
    cohostHoursSentence(closed, viewer),
    closed.window.startsAt,
  );
}
