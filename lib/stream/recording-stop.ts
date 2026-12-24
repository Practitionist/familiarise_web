/**
 * The one rule for a running recording: when the app cannot confirm that everyone in it agreed, it
 * stops. The stop is owed in `StreamRevocationOutbox` until Stream confirms it, and until then the
 * room counts as recording, so every consent restriction holds. The session itself goes on.
 */

import { RecordingConsentDecision, type Prisma } from "@prisma/client";

import { removeStageHolder } from "@/lib/meetings/stage-holders";
import prisma from "@/lib/prisma";
import {
  getStreamVideoClient,
  isExpectedStreamError,
  withStreamCircuitBreaker,
} from "@/lib/stream-client";
import { streamLogger } from "@/lib/stream-logger";
import {
  RECORDING_TYPE,
  STREAM_CALL_TYPE,
  toCallId,
} from "@/lib/stream/call-cid";
import { setPublishRights, silenceMembers } from "@/lib/stream/live-voices";
import {
  checkRecordingConsent,
  learnerRefusal,
  lockRecordingRoom,
  mustStaySilent,
  writeAnswerInTx,
} from "@/lib/stream/recording-consent";
import {
  orderRecordingInTx,
  recordingStopOwed,
  settleRecordingOrder,
  settleRecordingOrders,
  type RecordingOrder,
} from "@/lib/stream/revocation-intents";

/** The waits between one request's own tries; the sweep owns what they leave. */
const RETRY_WAITS_MS = [500, 1_500, 3_000];
const REQUEST_BUDGET_MS = 8_000;

const callState = async (streamCallId: string) => {
  const { call } = await withStreamCircuitBreaker(() =>
    getStreamVideoClient()
      .video.call(STREAM_CALL_TYPE, toCallId(streamCallId))
      .get(),
  );
  return call;
};

/** True once Stream took the stop, or says that the call is over, gone or not being recorded. */
async function stoppedAtStream(streamCallId: string): Promise<boolean> {
  try {
    await withStreamCircuitBreaker(() =>
      getStreamVideoClient()
        .video.call(STREAM_CALL_TYPE, toCallId(streamCallId))
        .stopRecording({ recording_type: RECORDING_TYPE }),
    );
    streamLogger.info("Recording stopped via API", { streamCallId });
    return true;
  } catch (error) {
    streamLogger.error("Failed to stop recording", error, { streamCallId });
  }
  try {
    const call = await callState(streamCallId);
    return Boolean(call.ended_at) || !call.recording;
  } catch (error) {
    return isExpectedStreamError(error);
  }
}

/**
 * Records that a room's recording is over: clears its flag and settles every order for it. Only for
 * the call and a recording that began by `at`, so an answer about an earlier one changes nothing.
 */
export async function recordRecordingStopped(
  meetingId: string,
  streamCallId: string,
  at: Date,
): Promise<boolean> {
  return prisma.$transaction(async (tx) => {
    const { count } = await tx.meeting.updateMany({
      where: {
        id: meetingId,
        streamCallId,
        OR: [{ recordingStartedAt: null }, { recordingStartedAt: { lte: at } }],
      },
      data: { isRecording: false },
    });
    if (count > 0) await settleRecordingOrders(tx, meetingId);
    return count > 0;
  });
}

/** Asks Stream to stop the room's recording, a few times at most and never past `deadlineMs`. True once it is confirmed. */
export async function stopRecordingNow(
  meetingId: string,
  deadlineMs = Date.now() + REQUEST_BUDGET_MS,
): Promise<boolean> {
  let first: string | null = null;
  for (let tries = 0; ; tries++) {
    const room = await prisma.meeting.findUnique({
      where: { id: meetingId },
      select: { streamCallId: true },
    });
    // A room that moved to a new call left the recording behind with the ended one.
    if (!room || (first && room.streamCallId !== first)) return true;
    first = room.streamCallId;
    const askedAt = new Date();
    if (
      (await stoppedAtStream(first)) &&
      (await recordRecordingStopped(meetingId, first, askedAt))
    ) {
      return true;
    }
    const wait = RETRY_WAITS_MS.at(tries);
    if (wait === undefined || Date.now() + wait >= deadlineMs) return false;
    await new Promise((resolve) => setTimeout(resolve, wait));
  }
}

/** Owes the room's recording a stop and asks for it now. True once Stream confirmed it; otherwise the sweep has it. */
export async function orderRecordingStop(
  meetingId: string,
  userId: string,
): Promise<boolean> {
  await prisma.$transaction(async (tx) => {
    await lockRecordingRoom(tx, meetingId);
    // Stream may be recording even where our flag was already cleared.
    await tx.meeting.update({
      where: { id: meetingId },
      data: { isRecording: true },
    });
    await orderRecordingInTx(tx, "RECORDING_STOP", meetingId, userId);
  });
  return stopRecordingNow(meetingId);
}

/**
 * Takes one person's voice, or stops the recording when Stream does not confirm it. Without a
 * recording running there is nothing to protect, so the failure is thrown.
 */
export async function silenceOrStop(
  meetingId: string,
  streamCallId: string,
  userId: string,
): Promise<void> {
  try {
    await setPublishRights(streamCallId, userId, false);
    await removeStageHolder(streamCallId, userId);
  } catch (error) {
    if (!(await mustStaySilent(meetingId, userId))) throw error;
    streamLogger.warn("A voice could not be taken; the recording stops", {
      meetingId,
    });
    await orderRecordingStop(meetingId, userId);
  }
}

/**
 * Gives a host or speaker their voice, or keeps them silent while a recording they have not allowed
 * runs. The grant clears an older revoke; the second look catches a recording claimed while it was written.
 */
export async function settleVoice(
  meetingId: string,
  streamCallId: string,
  userId: string,
): Promise<void> {
  if (!(await mustStaySilent(meetingId, userId))) {
    await setPublishRights(streamCallId, userId, true);
    // Unread, the answer is taken as a no.
    if (!(await mustStaySilent(meetingId, userId).catch(() => true))) return;
  }
  await silenceOrStop(meetingId, streamCallId, userId);
}

/**
 * Finishes a no that leaves the recording to the others: the person is silent, or the recording
 * stops. False while neither is confirmed.
 */
export async function applyGroupNo(
  order: RecordingOrder,
  streamCallId: string,
): Promise<boolean> {
  try {
    await silenceMembers(streamCallId, [order.userId]);
  } catch {
    return stopRecordingNow(order.meetingId);
  }
  await settleRecordingOrder(prisma, order);
  return true;
}

export interface RecordingClaim {
  meetingId: string;
  userId: string;
  startedAt: Date;
  order: RecordingOrder;
}

/**
 * Claims the room for a recording, with the starter's own yes and the check the start owes. Null
 * when it is already recording, is no longer recordable, or an earlier recording has not stopped.
 */
export async function claimRecording(
  meetingId: string,
  userId: string,
  recordable: Prisma.MeetingWhereInput,
): Promise<RecordingClaim | null> {
  const idle = await prisma.meeting.count({
    where: { id: meetingId, isRecording: false },
  });
  if (
    idle > 0 &&
    (await recordingStopOwed(prisma, meetingId)) &&
    !(await stopRecordingNow(meetingId))
  ) {
    return null;
  }
  return prisma.$transaction(async (tx) => {
    await lockRecordingRoom(tx, meetingId);
    const startedAt = new Date();
    const { count } = await tx.meeting.updateMany({
      where: { ...recordable, id: meetingId, isRecording: false },
      data: {
        isRecording: true,
        recordingStartedAt: startedAt,
        recordingStartedBy: userId,
      },
    });
    if (count === 0) return null;
    await writeAnswerInTx(
      tx,
      meetingId,
      userId,
      RecordingConsentDecision.GRANTED,
    );
    const order = await orderRecordingInTx(
      tx,
      "RECORDING_START_CHECK",
      meetingId,
      userId,
    );
    return { meetingId, userId, startedAt, order };
  });
}

/** Gives back a claim Stream was never asked to act on, with the earlier recording's start. */
export async function releaseClaim(
  { meetingId, userId, startedAt, order }: RecordingClaim,
  earlier: {
    recordingStartedAt: Date | null;
    recordingStartedBy: string | null;
  },
): Promise<void> {
  await prisma.$transaction(async (tx) => {
    await lockRecordingRoom(tx, meetingId);
    await settleRecordingOrder(tx, order);
    await tx.meeting.updateMany({
      where: {
        id: meetingId,
        isRecording: true,
        recordingStartedAt: startedAt,
        recordingStartedBy: userId,
      },
      data: {
        isRecording: false,
        recordingStartedAt: earlier.recordingStartedAt,
        recordingStartedBy: earlier.recordingStartedBy,
      },
    });
  });
}

/**
 * Whether a recording Stream has just started may go on: its claim still stands, nobody has owed it a
 * stop since, and the learners still allow it. The room lock orders this against every answer.
 */
export async function confirmRecordingStart({
  meetingId,
  order,
}: RecordingClaim): Promise<boolean> {
  if (await learnerRefusal(meetingId)) return false;
  return prisma.$transaction(async (tx) => {
    await lockRecordingRoom(tx, meetingId);
    if (await recordingStopOwed(tx, meetingId)) return false;
    return settleRecordingOrder(tx, order);
  });
}

/**
 * The sweep's turn at a start whose request died before it could confirm. A recording that everyone in
 * it allows goes on, with whoever does not silenced; one that cannot be confirmed is stopped.
 */
export async function verifyRecordingStart(
  meetingId: string,
  startedByUserId: string,
): Promise<boolean> {
  const room = await prisma.meeting.findUnique({
    where: { id: meetingId },
    select: { isRecording: true, streamCallId: true },
  });
  if (!room?.isRecording) return true;
  try {
    const askedAt = new Date();
    const call = await callState(room.streamCallId);
    if (call.ended_at || !call.recording) {
      return await recordRecordingStopped(
        meetingId,
        room.streamCallId,
        askedAt,
      );
    }
    if ((await learnerRefusal(meetingId)) === null) {
      const { toSilence, waitedFor } = await checkRecordingConsent(
        meetingId,
        startedByUserId,
      );
      await silenceMembers(room.streamCallId, [...toSilence, ...waitedFor]);
      return true;
    }
  } catch (error) {
    streamLogger.warn("An unconfirmed recording could not be checked", {
      meetingId,
      error: error instanceof Error ? error.message : String(error),
    });
  }
  return orderRecordingStop(meetingId, startedByUserId);
}
