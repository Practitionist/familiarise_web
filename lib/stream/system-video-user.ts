import {
  getStreamChatClient,
  withStreamCircuitBreaker,
} from "@/lib/stream-client";
import { isUserSynced, markUserSynced } from "@/lib/stream-cache";
import {
  SYSTEM_VIDEO_USER_ID,
  SYSTEM_VIDEO_USER_NAME,
} from "@/lib/stream/system-users";

/**
 * Makes sure the owner of every video call exists at Stream before a call names it.
 * Idempotent, and cached like any synced user; only creating a call needs it, never a join.
 */
export async function ensureSystemVideoUser(): Promise<void> {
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
