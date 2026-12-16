export type ReminderWindowLabel = "24h" | "1h" | "15m";

/** One window of one start time, so a session that moves owes each window again. */
export function reminderKey(
  occurrenceId: string,
  startsAt: Date,
  windowLabel: ReminderWindowLabel,
): string {
  return `${occurrenceId}:${Math.floor(startsAt.getTime() / 1000)}:${windowLabel}`;
}

const ENTITY_PREFIX = "occurrence:";

/** The reminder email's `EmailOutbox.entityRef`; the bell's dedupe key is the same {@link reminderKey}. */
export function appointmentReminderEntityRef(
  occurrenceId: string,
  startsAt: Date,
  windowLabel: ReminderWindowLabel,
): string {
  return `${ENTITY_PREFIX}${reminderKey(occurrenceId, startsAt, windowLabel)}`;
}

/** The `startsWith`/`endsWith` pair that finds one window's reminder refs. */
export function reminderEntityRefBounds(windowLabel: ReminderWindowLabel) {
  return { startsWith: ENTITY_PREFIX, endsWith: `:${windowLabel}` };
}

const REF_SHAPE = /^occurrence:(.+):(\d+):(24h|1h|15m)$/;

/** The session and start second any window's reminder ref names; null for any other ref. */
export function reminderRefSession(
  ref: string | null | undefined,
): { occurrenceId: string; startsAtSeconds: number; window: string } | null {
  const match = ref ? REF_SHAPE.exec(ref) : null;
  return match
    ? {
        occurrenceId: match[1],
        startsAtSeconds: Number(match[2]),
        window: match[3],
      }
    : null;
}

/** The occurrence and start second one window's ref names; null for any other shape. */
export function parseReminderEntityRef(
  ref: string,
  windowLabel: ReminderWindowLabel,
): { occurrenceId: string; startsAtSeconds: number } | null {
  const session = reminderRefSession(ref);
  return session?.window === windowLabel
    ? {
        occurrenceId: session.occurrenceId,
        startsAtSeconds: session.startsAtSeconds,
      }
    : null;
}
