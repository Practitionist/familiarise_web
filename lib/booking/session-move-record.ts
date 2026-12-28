/**
 * A host's move of one class session is recorded on that session's history
 * row alone: the reason carries the old start, the row's instant is when it
 * moved. "Moved once" and "may take its share back" are read from it.
 */
import type { Tx } from "@/lib/prisma";

const REASON_PREFIX = "Host moved this session from ";

export const sessionMoveReason = (from: Date): string =>
  `${REASON_PREFIX}${from.toISOString()}`;

/** The old start a history reason records, or null for any other reason. */
export function movedFromReason(reason: string | null): Date | null {
  if (!reason?.startsWith(REASON_PREFIX)) return null;
  const from = new Date(reason.slice(REASON_PREFIX.length));
  return Number.isNaN(from.getTime()) ? null : from;
}

/** Each of these sessions a host moved on its own: its old start and when it moved. */
export async function readSessionMoves(
  db: Pick<Tx, "bookingStatusHistory">,
  occurrenceIds: readonly string[],
): Promise<Map<string, { from: Date; at: Date }>> {
  const moves = new Map<string, { from: Date; at: Date }>();
  if (occurrenceIds.length === 0) return moves;
  const rows = await db.bookingStatusHistory.findMany({
    where: {
      entity: "OCCURRENCE",
      entityId: { in: [...occurrenceIds] },
      reason: { startsWith: REASON_PREFIX },
    },
    select: { entityId: true, reason: true, createdAt: true },
  });
  for (const row of rows) {
    const from = movedFromReason(row.reason);
    if (from) moves.set(row.entityId, { from, at: row.createdAt });
  }
  return moves;
}

/** The move an earlier run of this operation committed: one history row carries the operation's id. Null when none did. */
export async function readCommittedMove(
  db: Pick<Tx, "bookingStatusHistory">,
  operationId: string | null | undefined,
): Promise<{ createdAt: Date } | null> {
  if (!operationId) return null;
  return db.bookingStatusHistory.findUnique({
    where: { id: operationId },
    select: { createdAt: true },
  });
}
