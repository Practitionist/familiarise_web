/**
 * A date a host adds to a sold class is recorded on that session's history:
 * one row dates the 48 hours a learner may give it back in, and one row per
 * seat names who already had a booking then, so none made later counts.
 */
import type { Tx } from "@/lib/prisma";
import { HISTORY_FROM_CREATED } from "./transitions";

const ADDED_REASON = "Host added this session";
const CLASH_PREFIX = "Clashed when added with seat ";

/** How long after its notice an added session that clashes may be given back. */
export const GIVE_BACK_MS = 48 * 60 * 60 * 1000;

export const isAddedClashReason = (reason: string | null): boolean =>
  reason?.startsWith(CLASH_PREFIX) ?? false;

export async function recordAddedSessions(
  tx: Pick<Tx, "bookingStatusHistory">,
  args: {
    appointmentId: string;
    organizationId: string | null;
    actorUserId: string;
    at: Date;
    sessions: readonly { id: string; clashingSeatIds: readonly string[] }[];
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
    data: sessions.flatMap(({ id, clashingSeatIds }) => [
      row(id, HISTORY_FROM_CREATED, ADDED_REASON),
      ...clashingSeatIds.map((seatId) =>
        row(id, "SCHEDULED", `${CLASH_PREFIX}${seatId}`),
      ),
    ]),
  });
}

/** Each of these sessions a host added after the sale: when, and the seats it clashed for then. */
export async function readSessionAdds(
  db: Pick<Tx, "bookingStatusHistory">,
  occurrenceIds: readonly string[],
): Promise<Map<string, { at: Date; clashingSeatIds: Set<string> }>> {
  const adds = new Map<string, { at: Date; clashingSeatIds: Set<string> }>();
  if (occurrenceIds.length === 0) return adds;
  const rows = await db.bookingStatusHistory.findMany({
    where: {
      entity: "OCCURRENCE",
      entityId: { in: [...occurrenceIds] },
      OR: [{ reason: ADDED_REASON }, { reason: { startsWith: CLASH_PREFIX } }],
    },
    select: { entityId: true, reason: true, createdAt: true },
  });
  for (const row of rows) {
    if (row.reason === ADDED_REASON)
      adds.set(row.entityId, {
        at: row.createdAt,
        clashingSeatIds: new Set(),
      });
  }
  for (const { entityId, reason } of rows) {
    if (isAddedClashReason(reason))
      adds
        .get(entityId)
        ?.clashingSeatIds.add(reason!.slice(CLASH_PREFIX.length));
  }
  return adds;
}
