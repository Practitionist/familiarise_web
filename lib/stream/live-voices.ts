import { markStageHolder } from "@/lib/meetings/stage-holders";
import {
  getStreamVideoClient,
  isExpectedStreamError,
  withStreamCircuitBreaker,
} from "@/lib/stream-client";
import { STREAM_CALL_TYPE, toCallId } from "@/lib/stream/call-cid";
import { STREAM_PUBLISH_PERMISSIONS } from "@/lib/stream/video-contracts";

/** Who is in a live call now and who can be heard there, asked of and written to Stream, never our attendance rows. */

const roomCall = (streamCallId: string) =>
  getStreamVideoClient().video.call(STREAM_CALL_TYPE, toCallId(streamCallId));

/** Stream did not say who is in the room, or could not take a voice away; nobody may guess in its place. */
export class LiveRoomUnavailableError extends Error {
  constructor(cause: unknown) {
    super("The live room could not be read or changed", { cause });
    this.name = "LiveRoomUnavailableError";
  }
}

/**
 * Lets one person be heard and seen in a call, or takes that away, on top of their call
 * role. A call that does not exist at Stream has nobody to hear, so it counts as done.
 */
export async function setPublishRights(
  streamCallId: string,
  userId: string,
  mayPublish: boolean,
): Promise<void> {
  const permissions = [...STREAM_PUBLISH_PERMISSIONS];
  try {
    await withStreamCircuitBreaker(() =>
      roomCall(streamCallId).updateUserPermissions({
        user_id: userId,
        ...(mayPublish
          ? { grant_permissions: permissions }
          : { revoke_permissions: permissions }),
      }),
    );
  } catch (error) {
    if (!isExpectedStreamError(error)) throw error;
  }
}

/** Stream answers at most 100 rows, one per device, so a few people are asked about at a time. */
const PEOPLE_PER_READ = 20;
const ROWS_PER_READ = 100;

async function readInChunks(
  userIds: readonly string[],
  read: (chunk: string[]) => Promise<string[]>,
): Promise<Set<string>> {
  const found = new Set<string>();
  try {
    for (let i = 0; i < userIds.length; i += PEOPLE_PER_READ) {
      const rows = await withStreamCircuitBreaker(() =>
        read(userIds.slice(i, i + PEOPLE_PER_READ)),
      );
      // A full page may hide someone.
      if (rows.length >= ROWS_PER_READ) throw new Error("the answer was cut");
      for (const id of rows) found.add(id);
    }
  } catch (error) {
    throw new LiveRoomUnavailableError(error);
  }
  return found;
}

/** Which of these people are connected to the call right now. */
export function connectedAmong(
  streamCallId: string,
  userIds: readonly string[],
): Promise<Set<string>> {
  return readInChunks(userIds, async (chunk) => {
    const { participants } = await roomCall(streamCallId).queryCallParticipants(
      { filter_conditions: { user_id: { $in: chunk } }, limit: ROWS_PER_READ },
    );
    return participants.map((p) => p.user.id);
  });
}

/**
 * Takes the voice of everyone here who could enter the call without asking us again. Someone
 * who is not a member can enter only through the join route, which decides for them.
 */
export async function silenceMembers(
  streamCallId: string,
  userIds: readonly string[],
): Promise<void> {
  const members = await readInChunks(userIds, async (chunk) => {
    const page = await roomCall(streamCallId).queryMembers({
      filter_conditions: { user_id: { $in: chunk } },
      limit: ROWS_PER_READ,
    });
    return page.members.map((m) => m.user_id);
  });
  for (const userId of members) {
    try {
      await setPublishRights(streamCallId, userId, false);
    } catch (error) {
      throw new LiveRoomUnavailableError(error);
    }
    await markStageHolder(streamCallId, userId, false);
  }
}
