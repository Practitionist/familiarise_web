import type { Tx } from "@/lib/prisma";
import {
  clearOpeningNoticeTx,
  stageWithdrawnNoticeTx,
  type StagedNotice,
} from "./notices";

/** Takes back the person's request, or exactly `requestId`, while nobody has started on it; null when there is none. */
export async function withdrawErasureTx(
  tx: Tx,
  userId: string,
  requestId?: string,
): Promise<{
  request: { id: string; status: string; completedAt: Date | null };
  notice: StagedNotice;
} | null> {
  // The person's row first, as an erasure takes it, or the receipt could keep an address already
  // cleared. NO KEY: staff's doors hold the request while they key-share this row.
  await tx.$queryRaw`SELECT 1 FROM "User" WHERE "id" = ${userId}::uuid FOR NO KEY UPDATE`;
  // One conditional write, as staff's doors and the self-service deletion make: whoever moves the
  // request first has it, and the others match nothing.
  const [request] = await tx.erasureRequest.updateManyAndReturn({
    where: {
      userId,
      status: "PENDING",
      ...(requestId ? { id: requestId } : {}),
    },
    data: { status: "WITHDRAWN", completedAt: new Date() },
    select: { id: true, status: true, completedAt: true },
  });
  if (!request) return null;
  await clearOpeningNoticeTx(tx, request.id);
  const { email } = await tx.user.findUniqueOrThrow({
    where: { id: userId },
    select: { email: true },
  });
  const notice = await stageWithdrawnNoticeTx(tx, {
    id: request.id,
    userId,
    email,
  });
  return { request, notice };
}

/**
 * With the person's row locked: takes back every request opened since `since`, except one an erasure
 * has already started on, which nothing can stop.
 */
export async function withdrawErasuresSinceTx(
  tx: Tx,
  userId: string,
  since: Date,
): Promise<"none" | "stopped" | "under-way"> {
  const stopped = await tx.erasureRequest.updateManyAndReturn({
    where: { userId, status: "PENDING", requestedAt: { gte: since } },
    data: { status: "WITHDRAWN", completedAt: new Date() },
    select: { id: true },
  });
  for (const { id } of stopped) await clearOpeningNoticeTx(tx, id);
  const started = await tx.erasureRequest.count({
    where: { userId, status: "IN_PROGRESS" },
  });
  if (started > 0) return "under-way";
  return stopped.length > 0 ? "stopped" : "none";
}

/** Ends the clean-up's request for an account nobody used: its person is back. */
export async function withdrawUnusedRequestTx(
  tx: Tx,
  userId: string,
): Promise<void> {
  const ended = await tx.erasureRequest.updateManyAndReturn({
    where: { userId, status: "PENDING", openedByCleanUp: true },
    data: {
      status: "WITHDRAWN",
      completedAt: new Date(),
      notes: "Not erased: somebody signed in",
    },
    select: { id: true },
  });
  for (const { id } of ended) await clearOpeningNoticeTx(tx, id);
}
