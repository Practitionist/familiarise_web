import type { CalendarInterval } from "@/lib/scheduling/calendarUtils";

const ATOM_MS = 30 * 60 * 1000;

/** Whole-session picks as the half-hour list the scheduling APIs expect. */
export function atomsOf(
  picks: readonly { startsAt: string; endsAt: string }[],
): { startsAt: string; endsAt: string }[] {
  return picks.flatMap((pick) => {
    const atoms: { startsAt: string; endsAt: string }[] = [];
    const endMs = new Date(pick.endsAt).getTime();
    for (
      let at = new Date(pick.startsAt).getTime();
      at < endMs;
      at += ATOM_MS
    ) {
      atoms.push({
        startsAt: new Date(at).toISOString(),
        endsAt: new Date(at + ATOM_MS).toISOString(),
      });
    }
    return atoms;
  });
}

/** Whole sessions of `atomsPerSession` half-hours, by start, as the picker's own slots. */
export function sessionSlotsOf(
  starts: readonly string[],
  atomsPerSession: number,
): CalendarInterval[] {
  return atomsOf(
    starts.map((startsAt) => ({
      startsAt,
      endsAt: new Date(
        Date.parse(startsAt) + atomsPerSession * ATOM_MS,
      ).toISOString(),
    })),
  ).map((atom) => ({
    startTime: new Date(atom.startsAt),
    endTime: new Date(atom.endsAt),
    isAvailable: true,
    isBooked: false,
  }));
}
