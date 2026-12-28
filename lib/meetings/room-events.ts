import type { z } from "zod";

import {
  type roomLockChangedEventSchema,
  STAGE_QA_EVENT_TYPES,
  type stageChangedEventSchema,
} from "@/lib/meetings/stage-qa";
import { getStreamVideoClient } from "@/lib/stream-client";
import { streamLogger } from "@/lib/stream-logger";
import { STREAM_CALL_TYPE } from "@/lib/stream/call-cid";

type RoomEvent =
  | z.infer<typeof stageChangedEventSchema>
  | z.infer<typeof roomLockChangedEventSchema>;

/** Tells everyone in the room; false when the event did not go out. A viewer may not send events, so the server does. */
async function announce(
  callId: string,
  senderUserId: string,
  custom: RoomEvent,
): Promise<boolean> {
  try {
    await getStreamVideoClient()
      .video.call(STREAM_CALL_TYPE, callId)
      .sendCallEvent({ user_id: senderUserId, custom });
    return true;
  } catch (error) {
    streamLogger.warn("Could not announce a change in the room", {
      callId,
      type: custom.type,
      error: error instanceof Error ? error.message : String(error),
    });
    return false;
  }
}

/** Tells the room whose place on the stage changed. */
export const announceStageChange = (
  callId: string,
  senderUserId: string,
  targetUserId: string,
  action: NonNullable<z.infer<typeof stageChangedEventSchema>["action"]>,
  permissions?: string[],
): Promise<boolean> =>
  announce(callId, senderUserId, {
    type: STAGE_QA_EVENT_TYPES.STAGE_CHANGED,
    targetUserId,
    action,
    ...(permissions && { permissions }),
  });

/** Tells the room whether it is locked. */
export const announceRoomLock = (
  callId: string,
  senderUserId: string,
  locked: boolean,
): Promise<boolean> =>
  announce(callId, senderUserId, {
    type: STAGE_QA_EVENT_TYPES.ROOM_LOCK_CHANGED,
    locked,
  });
