import { RecordingConsentDecision } from "@prisma/client";
import { NextRequest, NextResponse } from "next/server";

import { requireApiAuth } from "@/lib/auth-helpers";
import { resolveMeetingAccess } from "@/lib/meetings/access";
import {
  markStageHolder,
  readStageHolders,
} from "@/lib/meetings/stage-holders";
import prisma from "@/lib/prisma";
import { setPublishRights } from "@/lib/stream/live-voices";
import {
  getRecordingNotice,
  recordRecordingConsent,
} from "@/lib/stream/recording-consent";
import {
  consentRequestSchema,
  type RecordingNotice,
} from "@/lib/stream/recording-consent-contract";
import { RecordingService } from "@/lib/stream/recording-service";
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

/** The answer is saved, but Stream could not be told; the person must not believe they are out of the recording. */
function notApplied(error: unknown, meetingId: string, message: string) {
  reportSentryError(error, {
    subsystem: "stream",
    op: "recordingConsent.apply",
    extra: { meetingId },
  });
  return NextResponse.json({ error: message }, { status: 502 });
}

const STILL_RECORDED =
  "Your choice is saved, but the recording could not be changed. Please leave the call while we investigate.";

/**
 * Makes one person's voice follow their answer, for everyone but a 1:1 learner. Returns the error only when
 * it matters: someone answering from the lobby has no voice yet, and joining sets it.
 */
async function applyVoice({
  notice,
  userId,
  declined,
  isRecording,
  streamCallId,
}: {
  notice: RecordingNotice;
  userId: string;
  declined: boolean;
  isRecording: boolean;
  streamCallId: string;
}): Promise<unknown> {
  let mustApply = isRecording;
  if (notice.audience === "VIEWER") {
    if (!declined) return null;
    // An unreadable stage list counts as on stage.
    const onStage = await readStageHolders(streamCallId).then(
      (ids) => ids.includes(userId),
      () => true,
    );
    // Without a yes and off the list, nobody could have brought them on stage.
    if (!onStage && notice.decision !== "GRANTED") return null;
    mustApply ||= onStage;
  } else if (declined && !isRecording) {
    // A host or speaker is silent only while a recording they refused runs.
    return null;
  }
  try {
    await setPublishRights(streamCallId, userId, !declined);
  } catch (error) {
    if (mustApply) return error;
    streamLogger.warn("A recording answer changed nothing in the call", {
      streamCallId,
      error: error instanceof Error ? error.message : String(error),
    });
    return null;
  }
  if (declined) await markStageHolder(streamCallId, userId, false);
  return null;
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

    const { decision } = parsed.data;
    if (!notice.canChange && decision !== notice.decision) {
      return NextResponse.json(
        {
          error:
            "This session was already recorded when you said no, so it can't be recorded again.",
        },
        { status: 409 },
      );
    }
    const { meetingId } = access;
    await recordRecordingConsent(meetingId, userId, decision);
    // Read after the answer is saved: a start claimed since then re-reads the answers itself.
    const room = await prisma.meeting.findUniqueOrThrow({
      where: { id: meetingId },
      select: { isRecording: true, streamCallId: true },
    });

    const declined = decision === RecordingConsentDecision.DECLINED;
    let recordingStopped = false;
    if (notice.audience === "LEARNER") {
      if (declined && room.isRecording) {
        const stop = await RecordingService.stopRecording(
          room.streamCallId,
          userId,
        );
        if (!stop.success) {
          return notApplied(
            new Error(stop.error ?? "Recording not stopped after a withdrawal"),
            meetingId,
            STILL_RECORDED,
          );
        }
        await prisma.meeting.updateMany({
          where: { id: meetingId, streamCallId: room.streamCallId },
          data: { isRecording: false },
        });
        recordingStopped = true;
      }
    } else {
      const failure = await applyVoice({
        notice,
        userId,
        declined,
        ...room,
      });
      if (failure) {
        return notApplied(
          failure,
          meetingId,
          declined
            ? STILL_RECORDED
            : "Your choice is saved. Rejoin the call to be heard.",
        );
      }
    }

    return NextResponse.json({
      ...(await getRecordingNotice(
        meetingId,
        userId,
        access,
        access.appointment,
      )),
      recordingStopped,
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
