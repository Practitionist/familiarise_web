import {
  getStreamChatClient,
  getStreamVideoClient,
  streamHttpStatus,
  withStreamCircuitBreaker,
} from "@/lib/stream-client";
import {
  forgetUserSynced,
  isUserSynced,
  markUserSynced,
} from "@/lib/stream-cache";
import { STREAM_CALL_TYPE } from "@/lib/stream/call-cid";
import { reportSentryError } from "@/lib/observability/report";
import { assertValidGetOrCreateCall } from "@/lib/stream/video-contracts";
import {
  SYSTEM_VIDEO_USER_ID,
  SYSTEM_VIDEO_USER_NAME,
} from "@/lib/stream/system-users";

/**
 * Makes sure the owner of every video call exists at Stream before a call names it.
 * Idempotent, and cached like any synced user; only creating a call needs it, never a join.
 */
async function ensureSystemVideoUser(): Promise<void> {
  if (isUserSynced(SYSTEM_VIDEO_USER_ID)) return;
  await withStreamCircuitBreaker(() =>
    getStreamChatClient().upsertUser({
      id: SYSTEM_VIDEO_USER_ID,
      name: SYSTEM_VIDEO_USER_NAME,
      role: "user",
    }),
  );
  markUserSynced(SYSTEM_VIDEO_USER_ID);
}

type VideoCall = ReturnType<
  ReturnType<typeof getStreamVideoClient>["video"]["call"]
>;
type CreatePayload = NonNullable<Parameters<VideoCall["getOrCreate"]>[0]>;

/**
 * Creates a call, or reads it when it exists, under its fixed owner. A failed create forgets the
 * cached owner, and one Stream refused on a cached owner is tried once more with the owner written again.
 */
export async function getOrCreateSystemCall(
  streamCallId: string,
  payload: CreatePayload,
) {
  const attempt = async () => {
    await ensureSystemVideoUser();
    assertValidGetOrCreateCall(payload);
    try {
      return await withStreamCircuitBreaker(() =>
        getStreamVideoClient()
          .video.call(STREAM_CALL_TYPE, streamCallId)
          .getOrCreate(payload),
      );
    } catch (error) {
      forgetUserSynced(SYSTEM_VIDEO_USER_ID);
      throw error;
    }
  };
  const ownerCached = isUserSynced(SYSTEM_VIDEO_USER_ID);
  try {
    return await attempt();
  } catch (error) {
    const status = streamHttpStatus(error) ?? 0;
    const refused = status >= 400 && status < 500 && status !== 429;
    if (!ownerCached || !refused) throw error;
    return attempt();
  }
}

const SESSION_TIMES = ["sessionStartsAt", "sessionEndsAt"] as const;

/**
 * Stream answers an existing call as it was created, so a room opened before its session moved
 * still shows the old time. Gives it the plan's; a failure is reported and never holds up a join.
 */
export async function keepCallOnTime(
  streamCallId: string,
  held: { custom: Record<string, unknown> },
  { data }: CreatePayload,
): Promise<void> {
  const planned = data?.custom ?? {};
  try {
    if (SESSION_TIMES.every((key) => held.custom[key] === planned[key])) return;
    await withStreamCircuitBreaker(() =>
      getStreamVideoClient()
        .video.call(STREAM_CALL_TYPE, streamCallId)
        .update({
          starts_at: data?.starts_at,
          custom: { ...held.custom, ...planned },
        }),
    );
  } catch (error) {
    reportSentryError(error, {
      subsystem: "stream",
      op: "keep-call-on-time",
      extra: { streamCallId },
    });
  }
}
