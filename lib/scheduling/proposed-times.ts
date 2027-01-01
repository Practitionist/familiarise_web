/**
 * Times an expert has proposed for a move the learner has not answered yet, as
 * the expert's own grids show them. They are never held: a pick may take one.
 */
import { z } from "zod";

import { formatDayLabel } from "@/lib/time/display";
import { ATOM_MS } from "@/lib/time/grid-zone";
import { timeRange } from "@/lib/time/time-range";

const proposedTimesSchema = z.array(
  z.object({
    startsAt: z.string().datetime(),
    endsAt: z.string().datetime(),
    title: z.string(),
    with: z.string().nullable(),
  }),
);

/** One proposed session as the grid route sends it. */
export type ProposedTimeWire = z.infer<typeof proposedTimesSchema>[number];

export interface ProposedTime {
  startMs: number;
  endMs: number;
  /** The plan being moved. */
  title: string;
  /** The learner it was proposed to. */
  to: string | null;
}

export const PROPOSED_HINT = "It isn't held, so you can still pick it.";

/** The grid answer's `proposals`; an answer without them has none. */
export function proposedTimesOf(raw: unknown): ProposedTime[] {
  const parsed = proposedTimesSchema.safeParse(raw);
  if (!parsed.success) return [];
  return parsed.data.map((time) => ({
    startMs: Date.parse(time.startsAt),
    endMs: Date.parse(time.endsAt),
    title: time.title,
    to: time.with,
  }));
}

/** "Proposed to Charlotte Reed", or the plan's name when the learner's is not known. */
export function proposedLabel({
  to,
  title,
}: Pick<ProposedTime, "to" | "title">): string {
  return to ? `Proposed to ${to}` : `Proposed for ${title}`;
}

/** The half-hours of a proposed time, by start. */
function atomsOf({ startMs, endMs }: ProposedTime): number[] {
  const atoms: number[] = [];
  for (
    let at = Math.floor(startMs / ATOM_MS) * ATOM_MS;
    at < endMs;
    at += ATOM_MS
  ) {
    atoms.push(at);
  }
  return atoms;
}

/** What each proposed half-hour says; the first proposal wins where two share one. */
export function proposedByAtom(
  times: readonly ProposedTime[],
): ReadonlyMap<number, string> {
  const labels = new Map<number, string>();
  for (const time of times) {
    for (const at of atomsOf(time)) {
      if (!labels.has(at)) labels.set(at, proposedLabel(time));
    }
  }
  return labels;
}

/**
 * The line above a calendar naming the proposed times of the shown `window` that
 * are not inside the open hours, where the calendar has no open time to outline.
 */
export function proposedOutsideHoursNote(
  times: readonly ProposedTime[],
  {
    window,
    isPublished,
    zone,
  }: {
    window: { startMs: number; endMs: number };
    isPublished: (startMs: number) => boolean;
    zone: string;
  },
): string | null {
  const outside = times.filter(
    (time) =>
      time.startMs < window.endMs &&
      time.endMs > window.startMs &&
      !atomsOf(time).every(isPublished),
  );
  if (outside.length === 0) return null;
  const named = outside.map((time) => {
    const start = new Date(time.startMs);
    const range = timeRange(start, new Date(time.endMs), zone, {
      clock: "grid",
    });
    return `${formatDayLabel(start, { zone })} · ${range} ${time.to ? `to ${time.to}` : `for ${time.title}`}`;
  });
  return `Proposed outside your open hours: ${named.join("; ")}. ${outside.length === 1 ? "It isn't" : "They aren't"} held.`;
}
