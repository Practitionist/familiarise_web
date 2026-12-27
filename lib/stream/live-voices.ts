import { removeStageHolder } from "@/lib/meetings/stage-holders";
import {
  getStreamVideoClient,
  isExpectedStreamError,
  withStreamCircuitBreaker,
} from "@/lib/stream-client";
import {
  STREAM_CALL_TYPE,
  toCallId,
  VIEWER_CALL_ROLE,
} from "@/lib/stream/call-cid";
import { STREAM_PUBLISH_PERMISSIONS } from "@/lib/stream/video-contracts";
import type { RunFailureReporter } from "@/lib/observability/run-failures";

/** Who is in a live call now and who can be heard there, asked of and written to Stream, never our attendance rows. */

const roomCall = (streamCallId: string) =>
  getStreamVideoClient().video.call(STREAM_CALL_TYPE, toCallId(streamCallId));

/** The sweep run a Stream call belongs to: its one failure report, and when it stops starting calls. */
export interface SweepRun {
  failures?: RunFailureReporter;
  deadlineMs?: number;
}

/** One Stream call under the breaker; a sweep's is not started once its deadline has passed. */
export async function askStream<T>(
  operation: () => Promise<T>,
  run: SweepRun = {},
): Promise<T> {
  if (run.deadlineMs !== undefined && Date.now() >= run.deadlineMs) {
    throw new Error("time budget spent before the call");
  }
  return withStreamCircuitBreaker(operation, undefined, run.failures);
}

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
  run?: SweepRun,
): Promise<void> {
  const permissions = [...STREAM_PUBLISH_PERMISSIONS];
  try {
    await askStream(
      () =>
        roomCall(streamCallId).updateUserPermissions({
          user_id: userId,
          ...(mayPublish
            ? { grant_permissions: permissions }
            : { revoke_permissions: permissions }),
        }),
      run,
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
  run?: SweepRun,
): Promise<Set<string>> {
  const found = new Set<string>();
  try {
    for (let i = 0; i < userIds.length; i += PEOPLE_PER_READ) {
      const rows = await askStream(
        () => read(userIds.slice(i, i + PEOPLE_PER_READ)),
        run,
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
  run?: SweepRun,
): Promise<Set<string>> {
  return readInChunks(
    userIds,
    async (chunk) => {
      const { participants } = await roomCall(
        streamCallId,
      ).queryCallParticipants({
        filter_conditions: { user_id: { $in: chunk } },
        limit: ROWS_PER_READ,
      });
      return participants.map((p) => p.user.id);
    },
    run,
  );
}

/** More pages than a full room fills; past them the answer is not a whole one. */
const MAX_MEMBER_PAGES = 10;

/** Everyone whose call role lets them be heard, by Stream's own member list. */
export async function membersWithVoice(
  streamCallId: string,
): Promise<Set<string>> {
  const heard = new Set<string>();
  let next: string | undefined;
  try {
    for (let page = 0; page < MAX_MEMBER_PAGES; page++) {
      const answer = await withStreamCircuitBreaker(() =>
        roomCall(streamCallId).queryMembers({ limit: ROWS_PER_READ, next }),
      );
      for (const { user_id, role } of answer.members) {
        if (role !== VIEWER_CALL_ROLE) heard.add(user_id);
      }
      next = answer.next;
      if (!next) return heard;
    }
    throw new Error("the member list was cut");
  } catch (error) {
    throw new LiveRoomUnavailableError(error);
  }
}

/**
 * Takes the voice of everyone here who could enter the call without asking us again. Someone
 * who is not a member can enter only through the join route, which decides for them. `taken`
 * collects whoever a write was sent for, whether or not it landed.
 */
export async function silenceMembers(
  streamCallId: string,
  userIds: readonly string[],
  taken: string[] = [],
): Promise<void> {
  const members = await readInChunks(userIds, async (chunk) => {
    const page = await roomCall(streamCallId).queryMembers({
      filter_conditions: { user_id: { $in: chunk } },
      limit: ROWS_PER_READ,
    });
    return page.members.map((m) => m.user_id);
  });
  for (const userId of members) {
    taken.push(userId);
    try {
      await setPublishRights(streamCallId, userId, false);
    } catch (error) {
      throw new LiveRoomUnavailableError(error);
    }
    await removeStageHolder(streamCallId, userId);
  }
}
