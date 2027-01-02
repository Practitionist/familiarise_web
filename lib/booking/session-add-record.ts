/**
 * A date a host adds to a sold class is recorded on that session's history:
 * one row dates the 48 hours a learner may give it back in, one says it falls
 * outside the days the class promised, and one row per seat names who already
 * had a booking then, so none made later counts.
 */
import type { Tx } from "@/lib/prisma";
import { HISTORY_FROM_CREATED } from "./transitions";

const ADDED_REASON = "Host added this session";
const OUTSIDE_REASON = "Outside the class's usual days when added";
const CLASH_PREFIX = "Clashed when added with seat ";

/** How long after its notice an added session may be given back. */
export const GIVE_BACK_MS = 48 * 60 * 60 * 1000;

/** A give-back row in words, without the seat it names; null for any other reason. */
export function addedSessionWords(reason: string | null): string | null {
  if (reason?.startsWith(CLASH_PREFIX))
    return "A learner already had a booking at this time";
  return reason === OUTSIDE_REASON
    ? "Outside the days the class promised"
    : null;
}

export async function recordAddedSessions(
  tx: Pick<Tx, "bookingStatusHistory">,
  args: {
    appointmentId: string;
    organizationId: string | null;
    actorUserId: string;
    at: Date;
    sessions: readonly {
      id: string;
      outsidePromise: boolean;
      clashingSeatIds: readonly string[];
    }[];
  },
): Promise<void> {
  const { appointmentId, organizationId, actorUserId, at, sessions } = args;
  const row = (id: string, fromStatus: string, reason: string) => ({
    entity: "OCCURRENCE" as const,
    entityId: id,
    appointmentId,
    organizationId,
    actorUserId,
    fromStatus,
    toStatus: "SCHEDULED",
    reason,
    createdAt: at,
  });
  await tx.bookingStatusHistory.createMany({
    data: sessions.flatMap(({ id, outsidePromise, clashingSeatIds }) => [
      row(id, HISTORY_FROM_CREATED, ADDED_REASON),
      ...(outsidePromise ? [row(id, "SCHEDULED", OUTSIDE_REASON)] : []),
      ...clashingSeatIds.map((seatId) =>
        row(id, "SCHEDULED", `${CLASH_PREFIX}${seatId}`),
      ),
    ]),
  });
}

export interface SessionAdd {
  at: Date;
  /** On a day the class had not promised when it was added. */
  outsidePromise: boolean;
  /** The seats that already had a booking then. */
  clashingSeatIds: Set<string>;
}

/** Each of these sessions a host added after the sale, as it was recorded then. */
export async function readSessionAdds(
  db: Pick<Tx, "bookingStatusHistory">,
  occurrenceIds: readonly string[],
): Promise<Map<string, SessionAdd>> {
  const adds = new Map<string, SessionAdd>();
  if (occurrenceIds.length === 0) return adds;
  const rows = await db.bookingStatusHistory.findMany({
    where: {
      entity: "OCCURRENCE",
      entityId: { in: [...occurrenceIds] },
      OR: [
        { reason: ADDED_REASON },
        { reason: OUTSIDE_REASON },
        { reason: { startsWith: CLASH_PREFIX } },
      ],
    },
    select: { entityId: true, reason: true, createdAt: true },
  });
  for (const row of rows) {
    if (row.reason === ADDED_REASON)
      adds.set(row.entityId, {
        at: row.createdAt,
        outsidePromise: false,
        clashingSeatIds: new Set(),
      });
  }
  for (const { entityId, reason } of rows) {
    const add = adds.get(entityId);
    if (!add) continue;
    if (reason === OUTSIDE_REASON) add.outsidePromise = true;
    if (reason?.startsWith(CLASH_PREFIX))
      add.clashingSeatIds.add(reason.slice(CLASH_PREFIX.length));
  }
  return adds;
}
