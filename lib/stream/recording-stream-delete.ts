/**
 * Deletes the copy Stream still holds for one recording segment. Stream keeps
 * its copy for 14 days, so a deletion that only clears our R2 object leaves a
 * playable copy upstream. Safe to retry: a call Stream does not know, or a
 * filename its listing lacks, is already gone. Failures are returned, not
 * reported, so a loop caller reports once per run.
 */

import {
  getStreamVideoClient,
  isExpectedStreamError,
  isStreamConfigured,
  withStreamCircuitBreaker,
} from "@/lib/stream-client";
import { STREAM_CALL_TYPE, toCallId } from "@/lib/stream/call-cid";
import { RecordingService } from "@/lib/stream/recording-service";

export async function deleteStreamRecordingCopy(recording: {
  streamCallId: string | null;
  streamRecordingId: string | null;
}): Promise<{ success: boolean; error?: string }> {
  if (!recording.streamCallId || !recording.streamRecordingId) {
    return { success: true };
  }
  if (!isStreamConfigured()) {
    return { success: false, error: "Stream is not configured" };
  }
  const filename = recording.streamRecordingId;
  const call = getStreamVideoClient().video.call(
    STREAM_CALL_TYPE,
    toCallId(recording.streamCallId),
  );
  try {
    // The delete needs Stream's session id, which only its listing carries.
    const listing = await RecordingService.getCallRecordingsFromStream(
      recording.streamCallId,
    );
    if (listing.status === "call-not-found") return { success: true };
    if (listing.status === "unavailable") {
      return { success: false, error: listing.error };
    }
    const match = listing.recordings.find((r) => r.filename === filename);
    if (!match) return { success: true };
    // The fallback answers an open breaker without a per-call Sentry event.
    const deleted = await withStreamCircuitBreaker(
      async () => {
        await call.deleteRecording({ session: match.session_id, filename });
        return true;
      },
      () => false,
    );
    if (!deleted) return { success: false, error: "Stream circuit is open" };
    // Gone only once a fresh listing no longer names the file.
    const after = await RecordingService.getCallRecordingsFromStream(
      recording.streamCallId,
    );
    if (after.status === "call-not-found") return { success: true };
    if (after.status === "unavailable") {
      return { success: false, error: after.error };
    }
    return after.recordings.some((r) => r.filename === filename)
      ? { success: false, error: "Stream still lists the recording" }
      : { success: true };
  } catch (error) {
    if (isExpectedStreamError(error)) return { success: true };
    return {
      success: false,
      error: error instanceof Error ? error.message : "Stream delete failed",
    };
  }
}

/**
 * Deletes every recording Stream holds for a call, named by a row or not; done
 * only once a fresh listing is empty. Failures are returned, not reported.
 */
export async function deleteStreamCallCopies(
  streamCallId: string,
): Promise<{ success: boolean; error?: string }> {
  if (!isStreamConfigured()) {
    return { success: false, error: "Stream is not configured" };
  }
  const listing =
    await RecordingService.getCallRecordingsFromStream(streamCallId);
  if (listing.status === "call-not-found") return { success: true };
  if (listing.status === "unavailable") {
    return { success: false, error: listing.error };
  }
  for (const { filename } of listing.recordings) {
    const deleted = await deleteStreamRecordingCopy({
      streamCallId,
      streamRecordingId: filename,
    });
    if (!deleted.success) return deleted;
  }
  if (listing.recordings.length === 0) return { success: true };
  const after =
    await RecordingService.getCallRecordingsFromStream(streamCallId);
  if (after.status === "call-not-found") return { success: true };
  if (after.status === "unavailable") {
    return { success: false, error: after.error };
  }
  return after.recordings.length > 0
    ? { success: false, error: "Stream still lists a recording of the call" }
    : { success: true };
}

const SESSION_CALLS_PAGE = 100;

/**
 * Every call Stream holds for a session, by the occurrence id each call carries; a reopened room
 * leaves its earlier calls behind, named by no row. Throws when Stream cannot list them all.
 */
export async function listSessionCallIds(
  occurrenceId: string,
): Promise<string[]> {
  const page = await withStreamCircuitBreaker(
    () =>
      getStreamVideoClient().video.queryCalls({
        filter_conditions: { "custom.occurrenceId": { $eq: occurrenceId } },
        limit: SESSION_CALLS_PAGE,
      }),
    () => null,
  );
  if (!page) throw new Error("Stream circuit is open");
  // Stream refuses the queryCalls cursor, so a second page means the list is not complete.
  if (page.next) throw new Error("Stream lists more calls than one page");
  return page.calls
    .filter(({ call }) => call.type === STREAM_CALL_TYPE)
    .map(({ call }) => call.id);
}
