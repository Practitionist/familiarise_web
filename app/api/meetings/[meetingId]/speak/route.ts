import { NextRequest, NextResponse } from "next/server";
import type { z } from "zod";

import { resolveMeetingAccess } from "@/lib/meetings/access";
import { callRoleFor } from "@/lib/meetings/call-roles";
import {
  claimClassVoice,
  classRoomSeats,
  confirmClassVoice,
  dropClassVoice,
  maySendGrant,
  readRoomLock,
} from "@/lib/meetings/class-voice";
import { announceStageChange } from "@/lib/meetings/room-events";
import { guardMeetingRoute } from "@/lib/meetings/route-guard";
import { addStageHolder } from "@/lib/meetings/stage-holders";
import {
  SPEAK_REFUSALS,
  type speakAnswerSchema,
} from "@/lib/meetings/stage-qa";
import { reportSentryError } from "@/lib/observability/report";
import { meetingStageLimiter } from "@/lib/rate-limit";
import {
  getStreamVideoClient,
  isExpectedStreamError,
  StreamUnavailableError,
  withStreamCircuitBreaker,
} from "@/lib/stream-client";
import { streamLogger } from "@/lib/stream-logger";
import {
  STREAM_CALL_TYPE,
  toCallId,
  VIEWER_CALL_ROLE,
} from "@/lib/stream/call-cid";
import { allowsRecording } from "@/lib/stream/recording-consent";
import { isRecordingEnabledForAppointment } from "@/lib/stream/recording-utils";
import {
  assertValidUpdateUserPermissions,
  type StreamPublishPermission,
} from "@/lib/stream/video-contracts";

/** Screen share is never among them: only a host gives it. */
const LEARNER_PERMISSIONS: StreamPublishPermission[] = [
  "send-audio",
  "send-video",
];

const answer = (body: z.infer<typeof speakAnswerSchema>) =>
  NextResponse.json(body);

const REFUSALS = {
  [SPEAK_REFUSALS.NOT_A_CLASS]: {
    status: 400,
    error: "Only a class room lets learners turn on their own microphone.",
  },
  [SPEAK_REFUSALS.HEARD_BY_ROLE]: {
    status: 400,
    error: "You can already speak in this room.",
  },
  [SPEAK_REFUSALS.NOT_LIVE]: {
    status: 409,
    error: "You can speak once the class has started.",
  },
  [SPEAK_REFUSALS.RECORDING_CONSENT_NEEDED]: {
    status: 409,
    error: "This class may be recorded. Allow the recording of you to speak.",
  },
  [SPEAK_REFUSALS.ACCESS_ENDED]: {
    status: 403,
    error: "You no longer have a place in this class.",
  },
} as const;

const refuse = (reason: keyof typeof REFUSALS) => {
  const { status, error } = REFUSALS[reason];
  return NextResponse.json({ error, reason }, { status });
};

const videoCall = (streamCallId: string) =>
  getStreamVideoClient().video.call(STREAM_CALL_TYPE, toCallId(streamCallId));

/** Whether a host has started the class: until then its call is in Stream's backstage. */
async function isLive(streamCallId: string): Promise<boolean> {
  try {
    const { call } = await withStreamCircuitBreaker(() =>
      videoCall(streamCallId).get(),
    );
    return call.backstage === false && !call.ended_at;
  } catch (error) {
    if (isExpectedStreamError(error)) return false;
    throw error;
  }
}

/**
 * POST /api/meetings/[meetingId]/speak
 * A class learner asks to turn on their microphone or camera. An open room lets them at once; in a
 * locked one the page raises their hand, as it does for anyone else who only watches.
 */
export async function POST(
  _req: NextRequest,
  { params }: { params: Promise<{ meetingId: string }> },
) {
  try {
    const guard = await guardMeetingRoute(
      params,
      "admit to",
      meetingStageLimiter,
    );
    if (!guard.ok) return guard.response;
    const { userId, access } = guard;
    const { meetingId } = access;

    const seats = classRoomSeats(access.appointment);
    if (seats === null) return refuse(SPEAK_REFUSALS.NOT_A_CLASS);
    if (callRoleFor(access, true) !== VIEWER_CALL_ROLE) {
      return refuse(SPEAK_REFUSALS.HEARD_BY_ROLE);
    }
    if (!(await isLive(access.streamCallId))) {
      return refuse(SPEAK_REFUSALS.NOT_LIVE);
    }
    // Support crew hold no seat, so only a host brings them on.
    if (access.collaboratorOf || (await readRoomLock(meetingId, seats))) {
      return answer({ outcome: "raise_hand" });
    }
    // Anyone heard in a session that may be recorded says yes to it first, whether or not it is recording now.
    const mayBeHeard = async () =>
      !isRecordingEnabledForAppointment(access.appointment) ||
      allowsRecording(meetingId, userId);
    if (!(await mayBeHeard())) {
      return refuse(SPEAK_REFUSALS.RECORDING_CONSENT_NEEDED);
    }

    const voice = await claimClassVoice({
      meetingId,
      userId,
      seats,
      byHost: false,
    });
    if (voice === "locked") return answer({ outcome: "raise_hand" });
    const busy = () =>
      NextResponse.json(
        { error: "One moment, please. Then press again." },
        { status: 429 },
      );
    if (voice === "busy") return busy();
    // Reopened since it was found live, so nobody has asked about the call the voice would be given in.
    if (voice.streamCallId !== access.streamCallId) {
      await dropClassVoice(voice);
      return busy();
    }
    try {
      // Listed before the grant, so a recording's start never meets a voice it does not know of.
      await addStageHolder(voice.streamCallId, userId);
      const grant = {
        user_id: userId,
        grant_permissions: [...LEARNER_PERMISSIONS],
      };
      assertValidUpdateUserPermissions(grant);
      if (!maySendGrant(voice)) {
        await dropClassVoice(voice);
        return busy();
      }
      await withStreamCircuitBreaker(() =>
        videoCall(voice.streamCallId).updateUserPermissions(grant),
      );
      // A seat that ended, a no or a lock saved while the grant was out takes it back.
      const [current, allowed] = await Promise.all([
        resolveMeetingAccess(meetingId, userId),
        mayBeHeard(),
      ]);
      if (!current.hasAccess || !allowed) {
        await dropClassVoice(voice);
        return refuse(
          current.hasAccess
            ? SPEAK_REFUSALS.RECORDING_CONSENT_NEEDED
            : SPEAK_REFUSALS.ACCESS_ENDED,
        );
      }
      if (!(await confirmClassVoice(voice))) {
        await dropClassVoice(voice);
        return answer({ outcome: "raise_hand" });
      }
    } catch (error) {
      await dropClassVoice(voice);
      throw error;
    }
    await announceStageChange(voice.streamCallId, userId, userId, "grant");
    streamLogger.info("Class learner may speak in an open room", {
      userId,
      meetingId,
    });
    return answer({ outcome: "granted", permissions: LEARNER_PERMISSIONS });
  } catch (error) {
    if (error instanceof StreamUnavailableError) {
      return NextResponse.json(
        { error: "Video is temporarily unavailable. Please try again." },
        { status: 503 },
      );
    }
    reportSentryError(error, { subsystem: "stream", op: "meetings.speak" });
    return NextResponse.json(
      { error: "Could not turn on your microphone. Please try again." },
      { status: 500 },
    );
  }
}
