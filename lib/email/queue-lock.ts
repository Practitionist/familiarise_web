/**
 * The lock order for mail, the same in every transaction that writes more than
 * one of these rows: the account row (`EmailSendingStop`), then `EmailOutbox`
 * rows in id order, then `EmailBatchOutbox` rows in id order. Each function
 * takes its `EmailOutbox` rows in one statement, before any is written.
 */
import { z } from "zod";
import type { SendingStopTx } from "./sending-stop";

type LockTx = Pick<SendingStopTx, "$queryRaw">;

const lockedIdsSchema = z.array(z.object({ id: z.string() }));

/** The rows one piece of a stop's hold moves; the rest go in the next piece. */
export const HOLD_PIECE = 500;

/**
 * The next piece of the queue due before `until`, after `afterId`: at most
 * {@link HOLD_PIECE} rows. A row another writer holds is passed over, never
 * waited for: it stays due, and the gate holds it.
 */
export async function lockQueuedPiece(
  tx: LockTx,
  until: Date,
  afterId: string | null,
): Promise<string[]> {
  const rows = await tx.$queryRaw`
    SELECT "id" FROM "EmailOutbox"
    WHERE "status" IN ('PENDING', 'RETRY')
      AND ("nextRetryAt" IS NULL OR "nextRetryAt" <= ${until})
      AND (${afterId}::uuid IS NULL OR "id" > ${afterId}::uuid)
    ORDER BY "id" LIMIT ${HOLD_PIECE} FOR UPDATE SKIP LOCKED`;
  return lockedIdsSchema.parse(rows).map((row) => row.id);
}

/**
 * The queued messages a stop or a reserve line holds back, which a release
 * makes due. A row another writer holds is passed over: that writer settles it.
 */
export async function lockHeldMail(tx: LockTx, now: Date): Promise<void> {
  await tx.$queryRaw`
    SELECT count(*) FROM (
      SELECT "id" FROM "EmailOutbox"
      WHERE "status" IN ('PENDING', 'RETRY') AND "nextRetryAt" > ${now}
        AND ("lastError" LIKE 'reserved:%' OR "lastError" LIKE 'stopped:%')
      ORDER BY "id" FOR UPDATE SKIP LOCKED) AS locked`;
}

/** Every message an erasure rewrites: sent to the person, about them, or replying to them. */
export async function lockPersonsMail(
  tx: LockTx,
  person: { userId: string; email: string },
): Promise<void> {
  await tx.$queryRaw`
    SELECT count(*) FROM (
      SELECT "id" FROM "EmailOutbox"
      WHERE "deliveryUserId" = ${person.userId}::uuid
        OR ("deliveryUserId" IS NULL AND "entityRef" = ${`user:${person.userId}`})
        OR lower("recipient") = lower(${person.email})
        OR lower("replyTo") = lower(${person.email})
        OR lower("entityRef") = lower(${`newsletter:${person.email}`})
        OR lower("entityRef") = lower(${`contact:${person.email}`})
      ORDER BY "id" FOR UPDATE) AS locked`;
}
