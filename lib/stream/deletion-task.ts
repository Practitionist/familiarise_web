import { z } from "zod";

/** How long Stream's delete task runs before it is asked again. */
export const STREAM_TASK_POLL_MS = 5 * 60_000;

/** `unknown` proves nothing about the delete: ask what Stream still holds. */
export type StreamDeletionTask =
  | { state: "completed" }
  | { state: "running"; status: string }
  | { state: "failed"; cause: string }
  | { state: "unknown" };

/** Asks Stream how a delete task went; throws when Stream cannot answer. */
export async function readStreamDeletionTask(
  taskId: string,
): Promise<StreamDeletionTask> {
  const { getStreamChatClient, isExpectedStreamError } =
    await import("@/lib/stream-client");
  try {
    const task = await getStreamChatClient().getTask(taskId);
    if (task.status === "completed") return { state: "completed" };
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
  if (!taskId) throw new Error(`Stream named no task for deleting ${cid}`);
  return taskId;
}
