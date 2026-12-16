/**
 * One reminder's identity: the session, the start instant the reminder is for
 * and the window. A session moved to a new start owes a new reminder; an
 * unmoved one dedupes. The email's `entityRef`, the bell's outbox key and the
 * sweep's staged lookups all derive from the functions here.
 */

export type ReminderWindowLabel = "24h" | "1h" | "15m";

const REF_PREFIX = "occurrence:";

/** `<occurrence>:<start instant, epoch ms>:<window>`, the bell's outbox key. */
export function appointmentReminderKey(
  occurrenceId: string,
  startsAt: Date,
  windowLabel: ReminderWindowLabel,
): string {
  return `${occurrenceId}:${startsAt.getTime()}:${windowLabel}`;
}

/** The `EmailOutbox.entityRef` of one reminder: the bell's key behind the occurrence prefix. */
export function appointmentReminderEntityRef(
  occurrenceId: string,
  startsAt: Date,
  windowLabel: ReminderWindowLabel,
): string {
  return `${REF_PREFIX}${appointmentReminderKey(occurrenceId, startsAt, windowLabel)}`;
}

/** The `entityRef` filter that matches every reminder staged for `windowLabel`. */
export function appointmentReminderRefFilter(
  windowLabel: ReminderWindowLabel,
): {
  startsWith: string;
  endsWith: string;
} {
  return { startsWith: REF_PREFIX, endsWith: `:${windowLabel}` };
}

/** The session and start instant a staged reference of `windowLabel` names; null for any other reference. */
export function readAppointmentReminderEntityRef(
  entityRef: string,
  windowLabel: ReminderWindowLabel,
): { occurrenceId: string; startsAt: Date } | null {
  const { startsWith, endsWith } = appointmentReminderRefFilter(windowLabel);
  if (!entityRef.startsWith(startsWith) || !entityRef.endsWith(endsWith)) {
    return null;
  }
  const named = entityRef.slice(
    startsWith.length,
    entityRef.length - endsWith.length,
  );
  const cut = named.lastIndexOf(":");
  if (cut <= 0) return null;
  const instant = named.slice(cut + 1);
  if (!/^\d+$/.test(instant)) return null;
  return {
    occurrenceId: named.slice(0, cut),
    startsAt: new Date(Number(instant)),
  };
}
