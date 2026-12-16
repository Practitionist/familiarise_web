import { z } from "zod";
import type { VendorStepOutcome } from "./vendor-step";

/** How long Stream's delete task runs before it is asked again. */
export const STREAM_TASK_POLL_MS = 5 * 60_000;

/**
 * What a STREAM step keeps: the delete task it waits on, or the task that failed. A "not found"
 * on a repeated delete proves nothing about an earlier task, so only a completed task settles it.
 */
const streamTaskPayload = z.object({
  streamTaskId: z.string().min(1).optional(),
  failedStreamTaskId: z.string().min(1).optional(),
});

/** The delete task a STREAM step waits on, and the one that failed, when it has them. */
export function streamTaskOf(payload: unknown): {
  waiting: string | null;
  failed: string | null;
} {
  const parsed = streamTaskPayload.safeParse(payload);
  if (!parsed.success) return { waiting: null, failed: null };
  return {
    waiting: parsed.data.streamTaskId ?? null,
    failed: parsed.data.failedStreamTaskId ?? null,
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
 * The outcome of a delete just issued. A new task is waited on. No task means Stream held nothing
 * to delete, which settles the step only when no earlier task is unconfirmed.
 */
export function issuedDeletionOutcome(
  taskId: string | null,
  prior: unknown,
  now: Date,
): VendorStepOutcome {
  if (taskId) return waitingFor(taskId, "accepted", now);
  const { waiting, failed } = streamTaskOf(prior);
  if (waiting) return waitingFor(waiting, "not yet confirmed", now);
  if (failed) {
    return {
      kind: "failed",
      error: `Stream's delete task ${failed} failed and a repeated delete found no user; confirm at Stream that the user and messages are gone`,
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

/** One attempt at the STREAM step: polls the task it waits on, else issues the delete. */
export async function streamDeletionStep(
  userId: string,
  payload: unknown,
  now: Date,
  erase: (userId: string) => Promise<string | null>,
): Promise<VendorStepOutcome> {
  const { waiting } = streamTaskOf(payload);
  if (waiting) return polledDeletionOutcome(waiting, now);
  return issuedDeletionOutcome(await erase(userId), payload, now);
}
