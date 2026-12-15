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

/** The occurrence and start second a ref names; null for any other shape. */
export function parseReminderEntityRef(
  ref: string,
  windowLabel: ReminderWindowLabel,
): { occurrenceId: string; startsAtSeconds: number } | null {
  const { startsWith, endsWith } = reminderEntityRefBounds(windowLabel);
  if (!ref.startsWith(startsWith) || !ref.endsWith(endsWith)) return null;
  const middle = ref.slice(startsWith.length, ref.length - endsWith.length);
  const match = /^(.+):(\d+)$/.exec(middle);
  if (!match) return null;
  return { occurrenceId: match[1], startsAtSeconds: Number(match[2]) };
}
