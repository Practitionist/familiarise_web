import { RecordingConsentDecision } from "@prisma/client";
import { NextRequest, NextResponse } from "next/server";

import { requireApiAuth } from "@/lib/auth-helpers";
import { resolveMeetingAccess } from "@/lib/meetings/access";
import { readStageHolders } from "@/lib/meetings/stage-holders";
import prisma from "@/lib/prisma";
import { silenceMembers } from "@/lib/stream/live-voices";
import {
  getRecordingNotice,
  saveRecordingAnswer,
  type SavedAnswer,
} from "@/lib/stream/recording-consent";
import {
  consentRequestSchema,
  type RecordingNotice,
} from "@/lib/stream/recording-consent-contract";
import {
  applyGroupNo,
  settleVoice,
  stopRecordingNow,
} from "@/lib/stream/recording-stop";
import { streamLogger } from "@/lib/stream-logger";
import { reportSentryError } from "@/lib/observability/report";

/** Only someone the room admits may read its notice or answer it. */
async function resolveConsentAccess(params: Promise<{ meetingId: string }>) {
  const authResult = await requireApiAuth();
  if (authResult.error) return { response: authResult.error };
  const userId = authResult.session.user.id;

  const access = await resolveMeetingAccess((await params).meetingId, userId);
  if (!access.hasAccess) {
    return {
      response: NextResponse.json(
        { error: access.message },
        { status: access.reason === "not_found" ? 404 : 403 },
      ),
    };
  }
  const notice = await getRecordingNotice(
    access.meetingId,
    userId,
    access,
    access.appointment,
  );
  return { response: null, userId, access, notice };
}

/** GET /api/meetings/[meetingId]/recording-consent: what this person is asked about recording, and their answer. */
export async function GET(
  _req: NextRequest,
  { params }: { params: Promise<{ meetingId: string }> },
) {
  try {
    const gate = await resolveConsentAccess(params);
    if (gate.response) return gate.response;
    return NextResponse.json(gate.notice);
  } catch (error) {
    reportSentryError(error, {
      subsystem: "stream",
      op: "recordingConsent.get",
    });
    return NextResponse.json(
      { error: "Could not load the recording notice" },
      { status: 500 },
    );
  }
}

/** The answer is saved, but Stream could not be told; the person must not believe it already holds in the call. */
function notApplied(error: unknown, meetingId: string, message: string) {
  reportSentryError(error, {
    subsystem: "stream",
    op: "recordingConsent.apply",
    extra: { meetingId },
  });
  return NextResponse.json({ error: message }, { status: 502 });
}

/** Brings the live room in line with a saved answer. Returns the error only when the person must hear of it. */
async function applyAnswer(
  { order, streamCallId, isRecording }: SavedAnswer,
  meetingId: string,
  userId: string,
  notice: RecordingNotice,
  declined: boolean,
): Promise<unknown> {
  if (order) {
    // What this leaves undone stays owed and is shown as pending; a 1:1 learner can only be left out by stopping.
    await (notice.audience === "LEARNER"
      ? stopRecordingNow(meetingId)
      : applyGroupNo(order, streamCallId));
    return null;
  }
  if (notice.audience === "LEARNER") return null;
  if (notice.audience === "VIEWER") {
    if (!declined) return null;
    // An unreadable stage list counts as on stage. Off both lists, nobody could have brought them on.
    const onStage = await readStageHolders(streamCallId).then(
      (ids) => ids.includes(userId),
      () => true,
    );
    const mayBeHeard =
      onStage ||
      (await prisma.meeting.count({
        where: { id: meetingId, speakingUserIds: { has: userId } },
      })) > 0;
    if (!mayBeHeard) return null;
    return silenceMembers(streamCallId, [userId]).then(
      () => null,
      (error: unknown) => error,
    );
  }
  // A host or speaker is silent only while a recording they refused runs.
  if (declined) return null;
  try {
    await settleVoice(meetingId, streamCallId, userId);
    return null;
  } catch (error) {
    // Someone answering from the lobby has no voice yet, and joining sets it.
    if (isRecording) return error;
    streamLogger.warn("A recording answer changed nothing in the call", {
      streamCallId,
      error: error instanceof Error ? error.message : String(error),
    });
    return null;
  }
}

/** POST /api/meetings/[meetingId]/recording-consent: saves the answer, then makes the live room follow it. */
export async function POST(
  req: NextRequest,
  { params }: { params: Promise<{ meetingId: string }> },
) {
  try {
    const gate = await resolveConsentAccess(params);
    if (gate.response) return gate.response;
    const { userId, access, notice } = gate;

    const parsed = consentRequestSchema.safeParse(
      await req.json().catch(() => null),
    );
    if (!parsed.success) {
      return NextResponse.json(
        { error: "decision must be GRANTED or DECLINED" },
        { status: 400 },
      );
    }
    if (!notice.required) {
      return NextResponse.json(
        { error: "You are not asked about recording for this session" },
        { status: 400 },
      );
    }

    const { decision, noticeVersion } = parsed.data;
    const declined = decision === RecordingConsentDecision.DECLINED;
    // A yes is a yes to what the person read; a no needs no notice, so it always counts.
    if (!declined && noticeVersion !== notice.noticeVersion) {
      return NextResponse.json(
        {
          error:
            "This question has changed since you opened the page. Please read it again and choose.",
          code: "RECORDING_NOTICE_CHANGED",
          notice,
        },
        { status: 409 },
      );
    }
    const { meetingId } = access;
    const saved = await saveRecordingAnswer({
      meetingId,
      userId,
      decision,
      audience: notice.audience,
    });
    if (!saved) {
      return NextResponse.json(
        {
          error:
            "This session was already recorded when you said no, so it can't be recorded again.",
        },
        { status: 409 },
      );
    }

    const failure = await applyAnswer(
      saved,
      meetingId,
      userId,
      notice,
      declined,
    );
    if (failure) {
      return notApplied(
        failure,
        meetingId,
        declined
          ? "Your choice is saved, but you are still on stage. Please turn your microphone and camera off, or leave the call."
          : "Your choice is saved. Rejoin the call to be heard.",
      );
    }

    const [answer, room] = await Promise.all([
      getRecordingNotice(meetingId, userId, access, access.appointment),
      prisma.meeting.findUniqueOrThrow({
        where: { id: meetingId },
        select: { isRecording: true },
      }),
    ]);
    return NextResponse.json({
      ...answer,
      recordingStopped: saved.order !== null && !room.isRecording,
    });
  } catch (error) {
    reportSentryError(error, {
      subsystem: "stream",
      op: "recordingConsent.post",
    });
    return NextResponse.json(
      { error: "Could not record your choice" },
      { status: 500 },
    );
  }
}
