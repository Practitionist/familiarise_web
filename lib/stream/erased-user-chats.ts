import {
  chunk,
  queryChannelsPaged,
  STREAM_BATCH_LIMIT,
  STREAM_CONCURRENCY_LIMIT,
} from "@/lib/stream/batch";
import {
  CONSULTATION_PREFIX,
  isDMChannel,
  SUBSCRIPTION_PREFIX,
} from "@/lib/stream-channel-ids";
import {
  getStreamChatClient,
  isExpectedStreamError,
} from "@/lib/stream-client";

/** A chat between two people; a collaborator chat is `messaging` too, but belongs to a plan's team. */
function isOneToOneChat(channelId: string | undefined): boolean {
  return (
    isDMChannel(channelId) ||
    [CONSULTATION_PREFIX, SUBSCRIPTION_PREFIX].some((prefix) =>
      channelId?.startsWith(prefix),
    )
  );
}

/**
 * Makes an erased person's one-to-one chats read-only for the other person; group chats stay open.
 * Throws until every one is confirmed, and must succeed before their Stream user is deleted, because
 * the chats are found by that user's membership.
 */
export async function freezeOneToOneChats(userId: string): Promise<void> {
  const chat = getStreamChatClient();
  const { channels, truncated } = await queryChannelsPaged((page) =>
    chat.queryChannels(
      { type: "messaging", members: { $in: [userId] }, frozen: false },
      {},
      { ...page, state: false, watch: false, presence: false },
    ),
  );
  const open = channels.filter((channel) => isOneToOneChat(channel.id));
  // One attempt's share of Stream's app-wide 300 updates a minute; the step's retries freeze the rest.
  for (const batch of chunk(
    open.slice(0, STREAM_BATCH_LIMIT),
    STREAM_CONCURRENCY_LIMIT,
  )) {
    await Promise.all(
      batch.map((channel) =>
        channel
          .updatePartial({ set: { frozen: true } })
          .catch((error: unknown) => {
            if (!isExpectedStreamError(error)) throw error;
          }),
      ),
    );
  }
  if (truncated || open.length > STREAM_BATCH_LIMIT) {
    throw new Error("More one-to-one chats are still to be made read-only");
  }
}
