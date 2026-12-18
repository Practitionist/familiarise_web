import { z } from "zod";
import type { Db } from "@/lib/prisma";
import type { VendorStepOutcome } from "./vendor-step";

/** How long Stream's delete task runs before it is asked again. */
export const STREAM_TASK_POLL_MS = 5 * 60_000;

/**
 * What a STREAM step keeps: the delete task it waits on, the task that failed, or that a delete
 * was issued whose task it never recorded. A "not found" on a repeated delete proves nothing about
 * an earlier delete, so once one was issued only a completed task settles the step.
 */
const streamTaskPayload = z.object({
  streamTaskId: z.string().min(1).optional(),
  failedStreamTaskId: z.string().min(1).optional(),
  streamDeleteIssuedAt: z.string().min(1).optional(),
});

/** What the STREAM step knows of its earlier deletes. */
export interface StreamDeletes {
  waiting: string | null;
  failed: string | null;
  issued: boolean;
}

export function streamTaskOf(payload: unknown): StreamDeletes {
  const parsed = streamTaskPayload.safeParse(payload);
  if (!parsed.success) return { waiting: null, failed: null, issued: false };
  return {
    waiting: parsed.data.streamTaskId ?? null,
    failed: parsed.data.failedStreamTaskId ?? null,
    issued: Boolean(parsed.data.streamDeleteIssuedAt),
  };
}

function waitingFor(
  taskId: string,
  status: string,
  now: Date,
): VendorStepOutcome {
  return {
    kind: "held",
    until: new Date(now.getTime() + STREAM_TASK_POLL_MS),
    reason: `Stream's delete task ${taskId} is ${status}`,
    payload: { streamTaskId: taskId },
  };
}

/**
 * The outcome of a delete just issued. A new task is waited on. No task means Stream held no such
 * user, which settles the step only for its first delete.
 */
export function issuedDeletionOutcome(
  taskId: string | null,
  prior: StreamDeletes,
  now: Date,
): VendorStepOutcome {
  if (taskId) return waitingFor(taskId, "accepted", now);
  if (prior.waiting) return waitingFor(prior.waiting, "not yet confirmed", now);
  if (prior.failed || prior.issued) {
    const earlier = prior.failed
      ? `delete task ${prior.failed} failed`
      : "earlier delete's task was never recorded";
    return {
      kind: "failed",
      error: `Stream's ${earlier} and a repeated delete found no user; confirm at Stream that the user and messages are gone`,
    };
  }
  return { kind: "sent" };
}

/**
 * Asks Stream how its delete task went. A read failure keeps the task for the next attempt; a
 * failed task is kept as failed, so the next attempt issues the delete again.
 */
export async function polledDeletionOutcome(
  taskId: string,
  now: Date,
): Promise<VendorStepOutcome> {
  const { getStreamChatClient } = await import("@/lib/stream-client");
  let task: { status: string; error?: { description: string } };
  try {
    task = await getStreamChatClient().getTask(taskId);
  } catch (error_) {
    const cause = error_ instanceof Error ? error_.message : String(error_);
    return {
      kind: "failed",
      error: `Stream's delete task ${taskId} could not be read: ${cause}`,
    };
  }
  if (task.status === "completed") return { kind: "sent" };
  if (task.status !== "failed") return waitingFor(taskId, task.status, now);
  const cause = task.error?.description ?? "no reason given";
  return {
    kind: "failed",
    error: `Stream's delete task ${taskId} failed: ${cause}`,
    payload: { failedStreamTaskId: taskId },
  };
}

/**
 * One attempt at the STREAM step, the only issuer of Stream's delete for the person: nothing once
 * the step is SENT, else polls the task it waits on, else marks the step and issues the delete.
 * Throws what `erase` throws.
 */
export async function runStreamDeletionStep(
  db: Pick<Db, "vendorErasureOutbox">,
  step: { erasureRequestId: string; userId: string },
  now: Date,
  erase: (userId: string) => Promise<string | null>,
): Promise<VendorStepOutcome> {
  const key = {
    erasureRequestId: step.erasureRequestId,
    vendor: "STREAM" as const,
    vendorRef: step.userId,
  };
  const stored = await db.vendorErasureOutbox.findUnique({
    where: { erasureRequestId_vendor_vendorRef: key },
    select: { payload: true, status: true },
  });
  if (stored?.status === "SENT") return { kind: "sent" };
  const prior = streamTaskOf(stored?.payload);
  if (prior.waiting) return polledDeletionOutcome(prior.waiting, now);
  // Written before the call: a task whose id is then lost is never taken for "no such user".
  await db.vendorErasureOutbox.updateMany({
    where: { ...key, status: { not: "SENT" } },
    data: {
      payload: {
        ...(prior.failed ? { failedStreamTaskId: prior.failed } : {}),
        streamDeleteIssuedAt: now.toISOString(),
      },
    },
  });
  return issuedDeletionOutcome(await erase(step.userId), prior, now);
}
