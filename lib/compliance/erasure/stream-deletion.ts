import { Prisma } from "@prisma/client";
import { z } from "zod";
import type { VendorStepOutcome } from "./vendor-step";

/** How long Stream's delete task runs before it is asked again. */
export const STREAM_TASK_POLL_MS = 5 * 60_000;

const streamTaskPayload = z.object({ streamTaskId: z.string().min(1) });

/** The Stream delete task a STREAM step waits on, when it has one. */
export function streamTaskOf(payload: unknown): string | null {
  const parsed = streamTaskPayload.safeParse(payload);
  return parsed.success ? parsed.data.streamTaskId : null;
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

/** A delete Stream accepted is owed until its task is done; no task means Stream held nothing to delete. */
export function issuedDeletionOutcome(
  taskId: string | null,
  now: Date,
): VendorStepOutcome {
  return taskId ? waitingFor(taskId, "accepted", now) : { kind: "sent" };
}

/** Asks Stream how its delete task went; a failed or unreadable task re-issues the delete on the next attempt. */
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
      payload: Prisma.DbNull,
    };
  }
  if (task.status === "completed") return { kind: "sent" };
  if (task.status !== "failed") return waitingFor(taskId, task.status, now);
  const cause = task.error?.description ?? "no reason given";
  return {
    kind: "failed",
    error: `Stream's delete task ${taskId} failed: ${cause}`,
    payload: Prisma.DbNull,
  };
}

/** One attempt at the STREAM step: polls the task it waits on, else issues the delete. */
export async function streamDeletionStep(
  userId: string,
  payload: unknown,
  now: Date,
  erase: (userId: string) => Promise<string | null>,
): Promise<VendorStepOutcome> {
  const taskId = streamTaskOf(payload);
  if (taskId) return polledDeletionOutcome(taskId, now);
  return issuedDeletionOutcome(await erase(userId), now);
}
