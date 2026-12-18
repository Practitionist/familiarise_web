/**
 * The unsaved picks of one booking, kept in sessionStorage so leaving the page
 * and coming back in the same tab does not lose them. Only instants are
 * stored; the grid re-checks each against its current data when it restores.
 */
import { z } from "zod";

import { ATOM_MS } from "@/lib/time/grid-zone";

const storedDraftSchema = z.object({
  /** The picked half-hour starts, ISO UTC. */
  starts: z.array(z.string().datetime()).min(1),
  /** The expert was placing outside their published hours. */
  outsideHours: z.boolean(),
});

export interface PickDraft {
  /** The picked half-hour starts, as instants in ms. */
  starts: number[];
  outsideHours: boolean;
}

/** The storage key of one booking's draft. */
export function pickDraftKey(eventType: string, eventId: string): string {
  return `scheduling-picks:${eventType}:${eventId}`;
}

export function serializePickDraft(draft: PickDraft): string {
  return JSON.stringify({
    starts: [...draft.starts]
      .sort((a, b) => a - b)
      .map((startMs) => new Date(startMs).toISOString()),
    outsideHours: draft.outsideHours,
  });
}

/** The draft a stored string holds; null when there is none or it cannot be read. */
export function parsePickDraft(raw: string | null): PickDraft | null {
  if (raw === null) return null;
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return null;
  }
  const parsed = storedDraftSchema.safeParse(value);
  if (!parsed.success) return null;
  return {
    starts: parsed.data.starts.map((iso) => Date.parse(iso)),
    outsideHours: parsed.data.outsideHours,
  };
}

/** Storage can be absent or refuse (private mode, quota); a lost draft never breaks the grid. */
export function readPickDraft(key: string): PickDraft | null {
  try {
    return parsePickDraft(window.sessionStorage.getItem(key));
  } catch {
    return null;
  }
}

/**
 * Stores the draft, or removes it once nothing is picked. False when storage
 * refused: the picks then live only in memory for this visit.
 */
export function writePickDraft(key: string, draft: PickDraft): boolean {
  try {
    if (draft.starts.length === 0) window.sessionStorage.removeItem(key);
    else window.sessionStorage.setItem(key, serializePickDraft(draft));
    return true;
  } catch {
    return false;
  }
}

/**
 * A restored draft against the grid's current data. The picks are read as
 * sessions of `sessionAtoms` half-hours, cut from the start of each unbroken
 * run; a session is kept only when every half-hour of it is still pickable.
 * `afterStart` tells a half-hour the session runs over from the one it starts
 * on, because a rule such as the booking horizon binds the start alone.
 */
export function recheckPickDraft(
  starts: readonly number[],
  sessionAtoms: number,
  isPickable: (startMs: number, afterStart: boolean) => boolean,
): { kept: number[]; droppedSessions: number } {
  const size = Math.max(1, sessionAtoms);
  const sorted = [...new Set(starts)].sort((a, b) => a - b);
  const kept: number[] = [];
  let droppedSessions = 0;
  let session: number[] = [];
  const close = () => {
    if (session.length === 0) return;
    if (
      session.length === size &&
      session.every((startMs, index) => isPickable(startMs, index > 0))
    ) {
      kept.push(...session);
    } else {
      droppedSessions += 1;
    }
    session = [];
  };
  for (const startMs of sorted) {
    const last = session[session.length - 1];
    if (
      session.length === size ||
      (last !== undefined && last + ATOM_MS !== startMs)
    ) {
      close();
    }
    session.push(startMs);
  }
  close();
  return { kept, droppedSessions };
}
