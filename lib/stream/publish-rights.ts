import {
  getStreamVideoClient,
  isExpectedStreamError,
  withStreamCircuitBreaker,
} from "@/lib/stream-client";
import { STREAM_CALL_TYPE, toCallId } from "@/lib/stream/call-cid";
import { STREAM_PUBLISH_PERMISSIONS } from "@/lib/stream/video-contracts";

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
      getStreamVideoClient()
        .video.call(STREAM_CALL_TYPE, toCallId(streamCallId))
        .updateUserPermissions({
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
