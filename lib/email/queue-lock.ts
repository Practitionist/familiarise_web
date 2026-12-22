/**
 * The lock order for mail, the same in every transaction that writes more than
 * one of these rows: the account row (`EmailSendingStop`), then `EmailOutbox`
 * rows in id order, then `EmailBatchOutbox` rows in id order. Each function
 * takes a transaction's queued rows in one statement, before it writes any.
 */
import type { SendingStopTx } from "./sending-stop";

type LockTx = Pick<SendingStopTx, "$queryRaw">;

/** Every queued message: what a refusal's hold may move, its own row included. */
export async function lockQueuedMail(tx: LockTx): Promise<void> {
  await tx.$queryRaw`
    SELECT count(*) FROM (
      SELECT "id" FROM "EmailOutbox" WHERE "status" IN ('PENDING', 'RETRY')
      ORDER BY "id" FOR UPDATE) AS locked`;
}

/** The queued messages a stop or a reserve line holds back, which a release makes due. */
export async function lockHeldMail(tx: LockTx, now: Date): Promise<void> {
  await tx.$queryRaw`
    SELECT count(*) FROM (
      SELECT "id" FROM "EmailOutbox"
      WHERE "status" IN ('PENDING', 'RETRY') AND "nextRetryAt" > ${now}
        AND ("lastError" LIKE 'reserved:%' OR "lastError" LIKE 'stopped:%')
      ORDER BY "id" FOR UPDATE) AS locked`;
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
        OR lower("recipient") = lower(${person.email})
        OR lower("replyTo") = lower(${person.email})
        OR lower("entityRef") = lower(${`newsletter:${person.email}`})
        OR lower("entityRef") = lower(${`contact:${person.email}`})
      ORDER BY "id" FOR UPDATE) AS locked`;
}
