import redis from "@/lib/redis";
import { STAGE_QUESTION_TTL_MS } from "@/lib/meetings/stage-qa";
import { streamLogger } from "@/lib/stream-logger";

/** Decides who is offered "Take off stage" and whose yes a recording waits for. Stream holds and enforces the grant, so never read a right from it. */
const stageHoldersKey = (callId: string) => `stage-holders:${callId}`;

/** One script, so a failure can never leave the set without its expiry. */
const ADD_STAGE_HOLDER_SCRIPT = `-- stage-holder-add
redis.call("sadd", KEYS[1], ARGV[1])
return redis.call("pexpire", KEYS[1], ARGV[2])`;

const warn = (op: string, callId: string, error: unknown) =>
  streamLogger.warn(`Could not ${op} the stage list`, {
    callId,
    error: error instanceof Error ? error.message : String(error),
  });

/** Lists someone before they are granted the stage, so nobody holds it unlisted; throws when it can't be written. */
export async function addStageHolder(
  callId: string,
  userId: string,
): Promise<void> {
  await redis.eval(
    ADD_STAGE_HOLDER_SCRIPT,
    [stageHoldersKey(callId)],
    [userId, String(STAGE_QUESTION_TTL_MS)],
  );
}

/** Takes someone off the list once their stage is gone. Never throws: a name left on it only means one more check. */
export async function removeStageHolder(
  callId: string,
  userId: string,
): Promise<void> {
  try {
    await redis.srem(stageHoldersKey(callId), userId);
  } catch (error) {
    warn("update", callId, error);
  }
}

export function readStageHolders(callId: string): Promise<string[]> {
  return redis.smembers(stageHoldersKey(callId));
}
