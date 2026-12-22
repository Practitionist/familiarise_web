import { Prisma } from "@prisma/client";
import { z } from "zod";
import type { Db } from "@/lib/prisma";
import {
  readStreamDeletionTask,
  STREAM_TASK_POLL_MS,
  type StreamDeletionTask,
} from "@/lib/stream/deletion-task";
import type { VendorStepOutcome } from "./vendor-step";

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
 * Asks Stream how its delete task went. A task that cannot be read, or that Stream no longer knows,
 * stays the one waited on; a failed task is kept as failed, so the next attempt deletes again.
 */
export async function polledDeletionOutcome(
  taskId: string,
  now: Date,
): Promise<VendorStepOutcome> {
  let task: StreamDeletionTask;
  try {
    task = await readStreamDeletionTask(taskId);
  } catch (error_) {
    const cause = error_ instanceof Error ? error_.message : String(error_);
    return {
      kind: "failed",
      error: `Stream's delete task ${taskId} could not be read: ${cause}`,
    };
  }
  switch (task.state) {
    case "completed":
      return { kind: "sent" };
    case "running":
      return waitingFor(taskId, task.status, now);
    case "unknown":
      return {
        kind: "failed",
        error: `Stream no longer knows its delete task ${taskId}; confirm at Stream that the user and messages are gone`,
      };
    case "failed":
      return {
        kind: "failed",
        error: `Stream's delete task ${taskId} failed: ${task.cause}`,
        payload: { failedStreamTaskId: taskId },
      };
  }
}

/** The calls that erase the person at Stream, in order. */
export interface StreamPrincipalCalls {
  /** Revokes their tokens and freezes their one-to-one chats. */
  prepare: (userId: string) => Promise<void>;
  /** Asks Stream to delete them; the task it runs, null when it holds no such user. */
  remove: (userId: string) => Promise<string | null>;
}

/**
 * Records that a delete is being issued, over the payload this attempt read. False when another
 * attempt changed it first, which then owns the delete.
 */
async function markDeleteIssued(
  db: Pick<Db, "vendorErasureOutbox">,
  key: { erasureRequestId: string; vendor: "STREAM"; vendorRef: string },
  stored: { payload: Prisma.JsonValue } | null,
  prior: StreamDeletes,
  now: Date,
): Promise<boolean> {
  const payload = {
    ...(prior.failed ? { failedStreamTaskId: prior.failed } : {}),
    streamDeleteIssuedAt: now.toISOString(),
  };
  if (!stored) {
    const { count } = await db.vendorErasureOutbox.createMany({
      data: [{ ...key, payload }],
      skipDuplicates: true,
    });
    return count > 0;
  }
  const { count } = await db.vendorErasureOutbox.updateMany({
    where: {
      ...key,
      status: { not: "SENT" },
      payload:
        stored.payload === null
          ? { equals: Prisma.AnyNull }
          : { equals: stored.payload },
    },
    data: { payload },
  });
  return count > 0;
}

/**
 * One attempt at the STREAM step, the only issuer of Stream's delete for the person: nothing once
 * the step is SENT, else polls the task it waits on, else prepares, marks the step and deletes.
 * Throws what the calls throw.
 */
export async function runStreamDeletionStep(
  db: Pick<Db, "vendorErasureOutbox">,
  step: { erasureRequestId: string; userId: string },
  now: Date,
  stream: StreamPrincipalCalls,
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
  await stream.prepare(step.userId);
  // Written before the delete: a task whose id is then lost is never taken for "no such user".
  if (!(await markDeleteIssued(db, key, stored, prior, now))) {
    return {
      kind: "held",
      until: new Date(now.getTime() + STREAM_TASK_POLL_MS),
      reason: "Another attempt is issuing Stream's delete",
    };
  }
  return issuedDeletionOutcome(await stream.remove(step.userId), prior, now);
}
