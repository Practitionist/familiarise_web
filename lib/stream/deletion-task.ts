import { z } from "zod";

/** How long Stream's delete task runs before it is asked again. */
export const STREAM_TASK_POLL_MS = 5 * 60_000;

/** How long a delete whose answer was lost may still land; well above the client's 30 s timeout. */
export const STREAM_DELETE_LANDS_WITHIN_MS = 5 * 60_000;

/** `unknown` proves nothing about the delete: ask what Stream still holds. */
export type StreamDeletionTask =
  | { state: "completed" }
  | { state: "running"; status: string }
  | { state: "failed"; cause: string }
  | { state: "unknown" };

const taskResults = z.record(z.string(), z.unknown());
/** What a task says of one item: `{ status, error? }`, or the status alone. */
const itemResult = z.union([
  z.string().transform((status) => ({ status, error: "" })),
  z.object({
    status: z.string().catch(""),
    error: z.string().catch(""),
  }),
]);

/** Why a finished task could not delete one of its items, or null; an unfamiliar result names none. */
function itemFailureOf(result: unknown): string | null {
  const items = taskResults.safeParse(result);
  if (!items.success) return null;
  for (const value of Object.values(items.data)) {
    const parsed = itemResult.safeParse(value);
    if (!parsed.success) continue;
    const { status, error } = parsed.data;
    if (error || status === "error" || status === "failed") {
      return error || status;
    }
  }
  return null;
}

/**
 * Asks Stream how a delete task went; throws when Stream cannot answer. A task
 * that completed with an error for one of its items has failed.
 */
export async function readStreamDeletionTask(
  taskId: string,
): Promise<StreamDeletionTask> {
  const { getStreamChatClient, isExpectedStreamError } =
    await import("@/lib/stream-client");
  try {
    const task = await getStreamChatClient().getTask(taskId);
    if (task.status === "completed") {
      const cause = itemFailureOf(task.result);
      return cause ? { state: "failed", cause } : { state: "completed" };
    }
    if (task.status !== "failed") {
      return { state: "running", status: task.status };
    }
    return {
      state: "failed",
      cause: task.error?.description ?? "no reason given",
    };
  } catch (error) {
    if (isExpectedStreamError(error)) return { state: "unknown" };
    throw error;
  }
}

const deletedChannelsPage = z.object({
  channels: z.array(z.object({ cid: z.string() })),
});

/**
 * Whether Stream still holds the data of a channel its ordinary query no longer
 * returns: it lists the channel as deleted until the hard delete has finished.
 */
export async function streamHoldsDeletedChannel(cid: string): Promise<boolean> {
  const { getStreamChatClient } = await import("@/lib/stream-client");
  const chat = getStreamChatClient();
  // The chat SDK has no method for this endpoint.
  const page = deletedChannelsPage.parse(
    await chat.post(`${chat.baseURL}/api/v2/chat/channels/deleted`, {
      filter_conditions: { cid: { $in: [cid] } },
      limit: 1,
    }),
  );
  return page.channels.some((channel) => channel.cid === cid);
}

/** Starts the hard delete of a channel and its messages; the task that does it. */
export async function startChannelHardDelete(cid: string): Promise<string> {
  const { getStreamChatClient } = await import("@/lib/stream-client");
  const { task_id: taskId } = await getStreamChatClient().deleteChannels(
    [cid],
    { hard_delete: true },
  );
  if (!taskId) throw new Error("Stream named no task for a channel delete");
  return taskId;
}
