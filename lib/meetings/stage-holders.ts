import redis from "@/lib/redis";
import { STAGE_QUESTION_TTL_MS } from "@/lib/meetings/stage-qa";
import { streamLogger } from "@/lib/stream-logger";

/**
 * Who a host brought on stage in a live room, so the room can offer to take them off
 * again: Stream reports nobody's grants but the reader's own. It only drives that
 * control. Stream enforces the grant, so a lost entry never gives or takes a right.
 */
const stageHoldersKey = (callId: string) => `stage-holders:${callId}`;

const warn = (op: string, callId: string, error: unknown) =>
  streamLogger.warn(`Could not ${op} the stage list`, {
    callId,
    error: error instanceof Error ? error.message : String(error),
  });

/** Records one person as on or off the stage. Never throws: the grant itself has already changed. */
export async function markStageHolder(
  callId: string,
  userId: string,
  onStage: boolean,
): Promise<void> {
  const key = stageHoldersKey(callId);
  try {
    if (!onStage) {
      await redis.srem(key, userId);
      return;
    }
    await redis.sadd(key, userId);
    await redis.pexpire(key, STAGE_QUESTION_TTL_MS);
  } catch (error) {
    warn("update", callId, error);
  }
}

export function readStageHolders(callId: string): Promise<string[]> {
  return redis.smembers(stageHoldersKey(callId));
}
