import type { ChatFrozenReason, Prisma } from "@prisma/client";

export const DAY_MS = 24 * 60 * 60 * 1000;

/** Days a chat stays open after the last session. */
export const CHAT_OPEN_DAYS = {
  // Shorter: 7, 30, 2. Close at the end: 0, 0, 0.
  singleSession: 14,
  mentorship: 30, // packs included
  event: 7, // an event's own chat and its plan's team chat
} as const;
export type ChatWindow = keyof typeof CHAT_OPEN_DAYS;
/** A chat and its history are deleted this long after its last session, never while a message is younger. */
export const CHAT_HISTORY_RETENTION_DAYS = 180;

/** An event chat created with this many people takes one message per person in this many seconds. */
export const EVENT_SLOW_MODE = { fromMembers: 100, seconds: 3 } as const;

/** An open channel is audited against Stream at least this often. */
export const LIVE_AUDIT_INTERVAL_MS = DAY_MS;
/** A read-only channel changes only through a mark or a rule deadline, so it is audited rarely. */
export const FROZEN_AUDIT_INTERVAL_MS = 30 * DAY_MS;
/** A failed row waits 5 minutes × 2^attempts, at most a day, and never gives up. */
export const RETRY_BASE_MS = 5 * 60_000;
export const MAX_RETRY_MS = DAY_MS;
/** Attempts at which a row is counted as stuck in the ops digest. */
export const STUCK_ATTEMPTS = 5;

/** A session that counts towards "last session": not deleted, not tentative, not cancelled or moved. */
export const LIVE_SESSION_WHERE = {
  deletedAt: null,
  isTentative: false,
  completionStatus: { notIn: ["CANCELLED", "RESCHEDULED"] },
} satisfies Prisma.AppointmentOccurrenceWhereInput;

/** The strongest reason first; a channel reopens only when no reason is left. */
export const FROZEN_REASON_ORDER: readonly ChatFrozenReason[] = [
  "MEMBER_ERASED",
  "ORG_DEACTIVATED",
  "MAINTENANCE",
  "EVENT_CANCELLED",
  "DORMANT",
];

export interface FrozenFacts {
  memberErased?: boolean;
  orgDeactivated?: boolean;
  maintenance?: boolean;
  eventCancelled?: boolean;
  readOnlyAt: Date | null;
}

const addDays = (at: Date, days: number) =>
  new Date(at.getTime() + days * DAY_MS);

/** When a chat closes for this window; null when nothing dates it yet. */
export function chatClosesAt(
  window: ChatWindow,
  lastSessionEndsAt: Date | null,
): Date | null {
  return lastSessionEndsAt
    ? addDays(lastSessionEndsAt, CHAT_OPEN_DAYS[window])
    : null;
}

/** When the channel and its history are deleted; null when nothing dates it yet. */
export function purgeAt(lastSessionEndsAt: Date | null): Date | null {
  return lastSessionEndsAt
    ? addDays(lastSessionEndsAt, CHAT_HISTORY_RETENTION_DAYS)
    : null;
}

/** The strongest reason that holds, or null for an open channel. */
export function frozenReason(
  facts: FrozenFacts,
  now: Date,
): ChatFrozenReason | null {
  const holds: Record<ChatFrozenReason, boolean> = {
    MEMBER_ERASED: Boolean(facts.memberErased),
    ORG_DEACTIVATED: Boolean(facts.orgDeactivated),
    MAINTENANCE: Boolean(facts.maintenance),
    EVENT_CANCELLED: Boolean(facts.eventCancelled),
    DORMANT: facts.readOnlyAt !== null && now >= facts.readOnlyAt,
  };
  return FROZEN_REASON_ORDER.find((reason) => holds[reason]) ?? null;
}

/** A purge waits until the newest message is also past the retention period. */
export function purgeBlockedUntil(
  lastMessageAt: Date | null,
  now: Date,
): Date | null {
  if (!lastMessageAt) return null;
  const until = addDays(lastMessageAt, CHAT_HISTORY_RETENTION_DAYS);
  return until > now ? until : null;
}

/** The next look: the earliest of the read-only deadline, the purge and the audit. */
export function nextDueAt(
  args: {
    readOnlyAt: Date | null;
    purgeAt: Date | null;
    frozen: ChatFrozenReason | null;
  },
  now: Date,
): Date {
  const audit = new Date(
    now.getTime() +
      (args.frozen ? FROZEN_AUDIT_INTERVAL_MS : LIVE_AUDIT_INTERVAL_MS),
  );
  const future = [args.readOnlyAt, args.purgeAt].filter(
    (at): at is Date => at !== null && at > now,
  );
  return new Date(Math.min(audit.getTime(), ...future.map((d) => d.getTime())));
}

/** When a failed row is retried. */
export function retryAt(attempts: number, now: Date): Date {
  const delay = Math.min(MAX_RETRY_MS, RETRY_BASE_MS * 2 ** attempts);
  return new Date(now.getTime() + delay);
}
