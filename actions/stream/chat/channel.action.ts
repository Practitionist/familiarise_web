/**
 * Creates a staff custom channel on Stream. Managed channels (events, team chats,
 * direct messages) are created only by the chat reconciler.
 *
 * Never a "use server" module: Stream's server API bypasses every permission check,
 * so an exported action here would let any browser mint channels and memberships.
 */

import { z } from "zod";
import { getStreamChatClient } from "@/lib/stream-client";
import { streamLogger } from "@/lib/stream-logger";
import { upsertUsersToStream } from "./user.action";
import { isChannelAlreadyExistsError } from "@/lib/stream-utils";
import { addRemainingMembers, createMemberChunk } from "@/lib/stream/batch";

// Input validation schemas
const channelTypeSchema = z.enum(["messaging", "team"]);
const channelIdSchema = z.string().min(1, "Channel ID is required");
const memberIdSchema = z.string().min(1, "Member ID is required");
const membersSchema = z
  .array(memberIdSchema)
  .min(1, "At least one member required");

const createChannelSchema = z.object({
  channelType: channelTypeSchema,
  channelId: channelIdSchema,
  channelName: z.string().optional(),
  members: membersSchema,
  createdById: memberIdSchema,
  additionalData: z.record(z.string(), z.unknown()).optional(),
  // #B2 Stream.io org tagging — pre-launch enterprise tag so admins can later
  // query Stream API by `custom.organization_id`. Optional so personal
  // (non-org) channels keep their existing shape (no stray null field).
  organizationId: z.string().min(1).nullable().optional(),
});

/**
 * Best-effort channel-scoped `channel_moderator` grant (#899). Non-fatal: chat
 * still works without it. Shared by createChannel and the collaborator-channel
 * path so the grant contract lives in one place.
 */
async function grantChannelModerator(
  channel: ReturnType<ReturnType<typeof getStreamChatClient>["channel"]>,
  userId: string,
  channelId: string,
): Promise<void> {
  try {
    await channel.assignRoles([
      { user_id: userId, channel_role: "channel_moderator" },
    ]);
  } catch (error) {
    streamLogger.warn("Failed to grant channel_moderator to channel host", {
      channelId,
      userId,
      error,
    });
  }
}

/**
 * Generic function to create a channel
 * Validates inputs and handles member deduplication
 */
export async function createChannel(input: {
  channelType: "messaging" | "team";
  channelId: string;
  channelName?: string;
  members: string[];
  createdById: string;
  moderatorIds?: string[];
  additionalData?: Record<string, unknown>;
  /**
   * Optional enterprise organization stamp. When non-null, written to the
   * channel's custom data as `organization_id` (snake_case per Stream's
   * convention) so org admins can list / query channels via Stream's
   * `queryChannels({filter: {organization_id: {$eq: orgId}}})`.
   * `null` / `undefined` → key omitted entirely so existing personal
   * channels created before this rollout don't gain a `null` field.
   */
  organizationId?: string | null;
}) {
  // Validate input
  const validated = createChannelSchema.parse(input);

  const client = getStreamChatClient();

  // Ensure creator is always included in members list
  const allMembers = Array.from(
    new Set([validated.createdById, ...validated.members]),
  );

  streamLogger.debug("Creating channel", {
    channelId: validated.channelId,
    type: validated.channelType,
    memberCount: allMembers.length,
    organizationId: validated.organizationId ?? undefined,
  });

  // Ensure all members exist in Stream before channel creation
  const upsertResult = await upsertUsersToStream(allMembers, {
    serverTrusted: Symbol.for("familiarise.stream.serverTrusted"),
  });
  const droppedIds = new Set(upsertResult?.droppedIds ?? []);
  const syncedMembers = allMembers.filter((id) => !droppedIds.has(id));
  if (
    droppedIds.has(validated.createdById) ||
    syncedMembers.length === 0 ||
    (validated.channelType === "messaging" &&
      allMembers.length >= 2 &&
      syncedMembers.length < 2)
  ) {
    throw new Error(
      "Stream channel requires consented creator and participants",
    );
  }

  // Merge the optional org stamp into additionalData. Use snake_case
  // (`organization_id`) to match Stream's chat field convention and the
  // other event tags in this file (webinar_id, class_id).
  const mergedAdditionalData: Record<string, unknown> = {
    ...(validated.additionalData ?? {}),
    ...(validated.organizationId
      ? { organization_id: validated.organizationId }
      : {}),
  };

  // Create the channel with members atomically
  // Note: Explicitly typing channel data for stream-chat v9
  // #1270 — `create()` carries its roster in the request body and Stream caps
  // that at 100 members, the same ceiling `upsertUsersToStream` above already
  // respects. A 150-seat webinar therefore built a valid roster and then threw
  // it at Stream in one oversized call, which was rejected outright. The
  // creator is first in `allMembers` by construction, so they are always inside
  // this chunk; the rest are added below.
  const createChannelData = {
    name: validated.channelName,
    created_by_id: validated.createdById,
    members: createMemberChunk(syncedMembers),
    ...(validated.channelType === "team" && syncedMembers.length >= 100
      ? { cooldown: 3 }
      : {}),
    ...mergedAdditionalData,
  };
  const channel = client.channel(
    validated.channelType,
    validated.channelId,
    createChannelData as Record<string, unknown>,
  );

  // F-HIGH-3: two simultaneous first joins can both miss `addMembers` and
  // both reach this create(); the loser rejects with Stream's duplicate-create
  // error. ADOPT the winner's channel instead of failing the caller — from
  // the awaited payment-webhook path that used to fail a real attendee's
  // booking join outright.
  let channelData;
  try {
    channelData = await channel.create();
  } catch (error) {
    if (!isChannelAlreadyExistsError(error)) throw error;

    // Lost the race. The winner created the same channelId from the same
    // roster, so continue down the normal post-create path (moderator grant,
    // existence cache). The raw create response is dropped (`null`) — callers
    // consume channelId/members, never the payload.
    channelData = null;
    streamLogger.info("Lost channel-create race; adopting existing channel", {
      channelId: validated.channelId,
      type: validated.channelType,
    });
  }

  // #1270 — everyone the create() chunk could not carry, 100 at a time. Runs
  // on the adopted path too: the winner created the same channel from the same
  // roster, so the same remainder is owed either way and `addMembers` is
  // idempotent for anyone already in.
  await addRemainingMembers(channel, syncedMembers);

  const moderatorId =
    validated.channelType === "team"
      ? validated.createdById
      : (mergedAdditionalData.dm_consultant_user_id as string | undefined);

  const moderatorsToGrant = Array.from(
    new Set([
      ...(moderatorId ? [moderatorId] : []),
      ...(input.moderatorIds ?? []).filter((id) => syncedMembers.includes(id)),
    ]),
  );

  for (const modId of moderatorsToGrant) {
    await grantChannelModerator(channel, modId, validated.channelId);
  }

  streamLogger.debug("Channel created successfully", {
    channelId: validated.channelId,
    memberCount: syncedMembers.length,
  });

  return {
    channelId: validated.channelId,
    members: syncedMembers,
    channelData,
  };
}
