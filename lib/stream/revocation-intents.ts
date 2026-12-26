/**
 * The durable Stream revocation intents, written without the Stream client, so a money transaction
 * can commit the intent it owes with its own rows. `access-revocation` drives them.
 */

import type {
  CollaboratorType,
  Prisma,
  StreamRevocationKind,
} from "@prisma/client";
import prisma, { type Tx } from "@/lib/prisma";
import { OUTBOX_OWED } from "@/lib/outbox/status";
import { markChatDirty } from "@/lib/stream/chat-channel/dirty-mark";

/** The revocations a mutating action owes Stream; erasure rows are written by the scrub. */
export type AccessRevocationKind = Exclude<
  StreamRevocationKind,
  "ERASURE_REVOKE"
>;

export interface AccessRevocationTarget {
  kind: AccessRevocationKind;
  userId: string;
  planId: string;
  planType?: CollaboratorType | null;
}

/**
 * Queues revocations for the moderation retry sweep. A target that already has
 * an open row is re-armed, so a capped row cannot swallow a new revocation; the
 * re-arm restarts the room scan, since a re-bought seat may hold earlier rooms again.
 * `nextRetryAt` holds the row back from the sweep while its writer drives it, and
 * the caller makes it fresh on every write, so it names this generation of the rows.
 * Inside a transaction pass its `tx`, so the rows commit or roll back with it.
 */
export async function enqueueStreamRevocationRetries(
  targets: AccessRevocationTarget[],
  nextRetryAt: Date,
  db: Tx = prisma,
): Promise<void> {
  if (targets.length === 0) return;
  await db.streamRevocationOutbox.updateMany({
    where: {
      erasureRequestId: null,
      status: { in: [...OUTBOX_OWED] },
      OR: targets.map((t) => ({
        kind: t.kind,
        planId: t.planId,
        userId: t.userId,
      })),
    },
    data: {
      status: "PENDING",
      attempts: 0,
      nextRetryAt,
      lastError: null,
      resumeAfter: null,
    },
  });
  await db.streamRevocationOutbox.createMany({
    data: targets.map((t) => ({
      kind: t.kind,
      userId: t.userId,
      planId: t.planId,
      planType: t.planType ?? null,
      nextRetryAt,
    })),
    skipDuplicates: true,
  });
}

/** A fresh intent waits this long for the sweep, so the sweep does not race its writer's drive. */
const INTENT_SWEEP_GRACE_MS = 2 * 60_000;

export const intentNotBefore = () =>
  new Date(Date.now() + INTENT_SWEEP_GRACE_MS);

type RecordingOrderKind = "RECORDING_STOP" | "RECORDING_START_CHECK";

/** Longer than a request can live, so the sweep never judges one that is still running. */
const START_CHECK_GRACE_MS = 5 * 60_000;

const recordingOrders = (meetingId: string, kinds: RecordingOrderKind[]) => ({
  erasureRequestId: null,
  kind: { in: kinds },
  planId: meetingId,
  status: { in: [...OUTBOX_OWED] },
});

/** One person's recording order for a room, at the generation its writer holds. */
export interface RecordingOrder {
  kind: RecordingOrderKind;
  meetingId: string;
  userId: string;
  generation: Date;
}

/**
 * Writes a recording order in the transaction that makes it necessary. A stop this person
 * already owes keeps its row and its attempts, so asking again never hides how long it is owed.
 */
export async function orderRecordingInTx(
  tx: Tx,
  kind: RecordingOrderKind,
  meetingId: string,
  userId: string,
): Promise<RecordingOrder> {
  if (kind === "RECORDING_STOP") {
    const open = await tx.streamRevocationOutbox.findFirst({
      where: { ...recordingOrders(meetingId, [kind]), userId },
      select: { nextRetryAt: true },
    });
    if (open?.nextRetryAt) {
      return { kind, meetingId, userId, generation: open.nextRetryAt };
    }
  }
  const generation =
    kind === "RECORDING_STOP"
      ? intentNotBefore()
      : new Date(Date.now() + START_CHECK_GRACE_MS);
  await enqueueStreamRevocationRetries(
    [{ kind, userId, planId: meetingId }],
    generation,
    tx,
  );
  return { kind, meetingId, userId, generation };
}

/** Settles one writer's own order; false when it was settled or written again meanwhile. */
export async function settleRecordingOrder(
  db: Tx,
  { kind, meetingId, userId, generation }: RecordingOrder,
): Promise<boolean> {
  const { count } = await db.streamRevocationOutbox.updateMany({
    where: {
      ...recordingOrders(meetingId, [kind]),
      userId,
      nextRetryAt: generation,
    },
    data: { status: "SENT", completedAt: new Date() },
  });
  return count > 0;
}

/** Settles every recording order of a room whose recording is over. */
export async function settleRecordingOrders(
  tx: Tx,
  meetingId: string,
): Promise<void> {
  await tx.streamRevocationOutbox.updateMany({
    where: recordingOrders(meetingId, [
      "RECORDING_STOP",
      "RECORDING_START_CHECK",
    ]),
    data: { status: "SENT", completedAt: new Date() },
  });
}

/** Whether a stop is still owed for the room, by anyone or by this person. */
export async function recordingStopOwed(
  db: Tx,
  meetingId: string,
  userId?: string,
): Promise<boolean> {
  const owed = await db.streamRevocationOutbox.count({
    where: {
      ...recordingOrders(meetingId, ["RECORDING_STOP"]),
      ...(userId ? { userId } : {}),
    },
  });
  return owed > 0;
}

const VOICE_CHECK = "CLASS_VOICE_CHECK" satisfies StreamRevocationKind;

/** Owes the sweep a look at one class learner's voice, until the caller settles this generation. */
export async function orderVoiceCheck(
  meetingId: string,
  userId: string,
): Promise<Date> {
  const generation = new Date(Date.now() + START_CHECK_GRACE_MS);
  await enqueueStreamRevocationRetries(
    [{ kind: VOICE_CHECK, userId, planId: meetingId }],
    generation,
  );
  return generation;
}

/**
 * The same for everyone a lock takes the voice of. An open order belongs to a grant still on its
 * way, which may land after the lock's revoke, so it is left to that grant's writer.
 */
export async function orderVoiceChecksInTx(
  tx: Tx,
  meetingId: string,
  userIds: readonly string[],
): Promise<Date> {
  const generation = new Date(Date.now() + START_CHECK_GRACE_MS);
  await tx.streamRevocationOutbox.createMany({
    data: userIds.map((userId) => ({
      kind: VOICE_CHECK,
      userId,
      planId: meetingId,
      nextRetryAt: generation,
    })),
    skipDuplicates: true,
  });
  return generation;
}

const openVoiceChecks = (meetingId: string) =>
  ({
    erasureRequestId: null,
    kind: VOICE_CHECK,
    planId: meetingId,
    status: { in: [...OUTBOX_OWED] },
  }) satisfies Prisma.StreamRevocationOutboxWhereInput;

/** Settles the caller's own voice orders; one written again since stays owed. */
export async function settleVoiceChecks(
  meetingId: string,
  userIds: string[],
  generation: Date,
): Promise<void> {
  if (userIds.length === 0) return;
  await prisma.streamRevocationOutbox.updateMany({
    where: {
      ...openVoiceChecks(meetingId),
      userId: { in: userIds },
      nextRetryAt: generation,
    },
    data: { status: "SENT", completedAt: new Date() },
  });
}

/** The class learners whose voice Stream has not confirmed yet. */
export async function voiceChecksOwed(
  tx: Tx,
  meetingId: string,
): Promise<string[]> {
  const rows = await tx.streamRevocationOutbox.findMany({
    where: openVoiceChecks(meetingId),
    select: { userId: true },
  });
  return rows.flatMap(({ userId }) => userId ?? []);
}

/** A refund that ended a seat: its `Refund` row and the payer. */
export interface RefundRevocationIntent {
  refundId: string;
  payerUserId: string;
}

export const refundTarget = (intent: RefundRevocationIntent) => ({
  kind: "REFUND_ACCESS_REVOKE" as const,
  userId: intent.payerUserId,
  planId: intent.refundId,
});

/**
 * Writes the refund's revocation intent through the refund's own transaction,
 * so both commit together; a failure rolls the refund back. Returns the row's generation.
 */
export async function persistRefundRevocationInTx(
  tx: Tx,
  intent: RefundRevocationIntent,
): Promise<Date> {
  const generation = intentNotBefore();
  await enqueueStreamRevocationRetries([refundTarget(intent)], generation, tx);
  await markChatDirty(tx, [{ scope: "USER", scopeId: intent.payerUserId }]);
  return generation;
}
