import {
  intervalCountOf,
  isDeadOccurrence,
} from "@/lib/appointments/occurrences";
import { TWENTY_FOUR_HOURS_IN_MS } from "@/utils/scheduling-engine/slotTimeUtils";

interface ReplanRow {
  startsAt: Date | string;
  endsAt: Date | string;
  isTentative?: boolean | null;
  completionStatus?: string | null;
  deletedAt?: Date | string | null;
}

/**
 * The confirmed sessions a new plan of a recurring booking leaves in place: none
 * until one has ended, then every ended one and every one starting within 24
 * hours. The allocator and the class planning screens both count by it.
 */
export function keptByReplan<T extends ReplanRow>(
  rows: readonly T[],
  now: Date,
): T[] {
  const nowMs = now.getTime();
  const ended = (row: T) => new Date(row.endsAt).getTime() <= nowMs;
  const confirmed = rows.filter(
    (row) => !row.isTentative && !isDeadOccurrence(row),
  );
  if (!confirmed.some(ended)) return [];
  return confirmed.filter(
    (row) =>
      ended(row) ||
      new Date(row.startsAt).getTime() < nowMs + TWENTY_FOUR_HOURS_IN_MS,
  );
}

/** The 30-minute atoms those rows cover, the unit the allocator counts in. */
export function atomsOfRows(
  rows: readonly Pick<ReplanRow, "startsAt" | "endsAt">[],
): number {
  return rows.reduce((atoms, row) => atoms + intervalCountOf(row), 0);
}
