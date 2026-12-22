/**
 * A class session is named by its stored number on every screen, the number
 * its materials, recordings, checkout and invoice go by. A make-up is the live
 * row that shares its number with a missed (host-cancelled or voided) row.
 */

type DateLike = Date | string | null;

export interface NumberedClassSession {
  id: string;
  ordinal: number;
  completionStatus: string | null;
  hostCancelledAt?: DateLike;
  voidedAt?: DateLike;
  deletedAt?: DateLike;
}

export interface StoredSessionNumber {
  number: number;
  makeUp: boolean;
}

const NOT_RUNNING: ReadonlySet<string> = new Set([
  "CANCELLED",
  "RESCHEDULED",
  "VOIDED",
]);

const isMissed = (s: NumberedClassSession) =>
  !!(s.hostCancelledAt ?? s.voidedAt);

const isLive = (s: NumberedClassSession) =>
  !s.deletedAt && !NOT_RUNNING.has(s.completionStatus ?? "");

/** The live row at a missed session's number: its make-up, started or held too. */
export function makeUpOf<T extends NumberedClassSession>(
  sessions: readonly T[],
  source: T,
): T | undefined {
  return sessions.find(
    (s) => s.ordinal === source.ordinal && s.id !== source.id && isLive(s),
  );
}

/** Each class session's stored number by row id, and whether the row is a make-up. */
export function storedSessionNumbers(
  sessions: readonly NumberedClassSession[],
): Map<string, StoredSessionNumber> {
  const makeUps = new Set(
    sessions
      .filter(isMissed)
      .map((source) => makeUpOf(sessions, source)?.id)
      .filter((id) => id !== undefined),
  );
  return new Map(
    sessions.map((s) => [
      s.id,
      { number: s.ordinal, makeUp: makeUps.has(s.id) },
    ]),
  );
}

/** "Session 2", or "Session 2 · make-up". */
export function sessionNumberLabel(number: number, makeUp = false): string {
  return makeUp ? `Session ${number} · make-up` : `Session ${number}`;
}
