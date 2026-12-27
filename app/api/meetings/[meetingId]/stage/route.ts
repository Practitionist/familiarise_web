import { NextRequest, NextResponse } from "next/server";
import type { z } from "zod";

import {
  liveParticipant,
  NOT_COLLABORATOR_ROW,
} from "@/lib/booking/participants";
import { currentTeam, teamPlanOf } from "@/lib/collaborators/team";
import { isPresenterRole } from "@/lib/collaborators/roles";
import { mayHostSession } from "@/lib/enterprise/membership-guards";
import {
  guardMeetingRoute,
  type MeetingRouteGrant,
} from "@/lib/meetings/route-guard";
import {
  addStageHolder,
  readStageHolders,
  removeStageHolder,
} from "@/lib/meetings/stage-holders";
import {
  claimClassVoice,
  classRoomSeats,
  confirmClassVoice,
  dropClassVoice,
  heardByRole,
  maySendGrant,
  muteConnected,
  retireClassVoice,
} from "@/lib/meetings/class-voice";
import { announceStageChange } from "@/lib/meetings/room-events";
import { stageRequestSchema } from "@/lib/meetings/stage-qa";
import { meetingStageLimiter } from "@/lib/rate-limit";
import { isOneToManyAppointmentType } from "@/lib/meetings/room-ready";
import { roomAppointmentType } from "@/lib/meetings/room-type";
import prisma from "@/lib/prisma";
import {
  getStreamVideoClient,
  StreamUnavailableError,
  withStreamCircuitBreaker,
} from "@/lib/stream-client";
import { streamLogger } from "@/lib/stream-logger";
import { STREAM_CALL_TYPE, toCallId } from "@/lib/stream/call-cid";
import {
  assertValidUpdateUserPermissions,
  STREAM_PUBLISH_PERMISSIONS,
} from "@/lib/stream/video-contracts";
import { silenceOrStop } from "@/lib/stream/recording-stop";
import { allowsRecording } from "@/lib/stream/recording-consent";
import { isRecordingEnabledForAppointment } from "@/lib/stream/recording-utils";
import { reportSentryError } from "@/lib/observability/report";
import { revokeCollaboratorAccess } from "@/lib/stream/access-revocation";

type StageAccess = MeetingRouteGrant["access"];

/** Only the people who run a webinar or class room may read or change who is on its stage. */
function stageRefusal(
  access: StageAccess,
  userId: string,
  meetingId: string,
): NextResponse | null {
  if (access.role !== "host") {
    streamLogger.warn(
      "Meeting stage moderation refused — caller is not the host",
      { userId, meetingId, role: access.role },
    );
    return NextResponse.json(
      {
        error:
          "Only a host or co-presenter can manage stage permissions for this session.",
        reason: "not_host",
      },
      { status: 403 },
    );
  }
  const appointmentType = roomAppointmentType(access.appointment);
  if (appointmentType && !isOneToManyAppointmentType(appointmentType)) {
    return NextResponse.json(
      { error: "Stage moderation is only used for webinar and class rooms." },
      { status: 400 },
    );
  }
  return null;
}

/** True for the plan owner and the occurrence host, whose call role publishes without a grant. */
async function hostsTheRoom(
  access: StageAccess,
  userId: string,
): Promise<boolean> {
  const profile = await prisma.expertProfile.findUnique({
    where: { userId },
    select: { id: true },
  });
  return (
    profile !== null &&
    [
      access.appointment?.webinar?.webinarPlan?.expertProfileId,
      access.appointment?.class?.classPlan?.expertProfileId,
      access.occurrence?.expertProfileId,
    ].includes(profile.id) &&
    mayHostSession(prisma, stagePlanOf(access), profile.id)
  );
}

const stagePlanOf = (access: StageAccess) =>
  access.appointment?.webinar?.webinarPlan ??
  access.appointment?.class?.classPlan;

/** Why this person may not be brought on or taken off the stage as Postgres stands now, or null. */
async function stageTargetRefusal(
  access: StageAccess,
  targetUserId: string,
  action: z.infer<typeof stageRequestSchema>["action"],
): Promise<{ error: string; reason: string } | null> {
  // An extra session's learner holds the seat on the class itself.
  const appointmentId = (access.appointment?.extraOf ?? access.appointment)?.id;
  if (!appointmentId) return null;
  const targetSeat = await prisma.appointmentParticipant.findFirst({
    where: {
      appointmentId,
      ...liveParticipant(targetUserId),
      ...NOT_COLLABORATOR_ROW,
    },
    select: { id: true },
  });
  // Crew hold no seat: they are in the room because they are on the plan's team.
  const plan = teamPlanOf(access.appointment);
  const teamMember =
    plan && (action === "revoke" || !targetSeat)
      ? (await currentTeam(prisma, plan)).find(
          (member) => member.userId === targetUserId,
        )
      : undefined;
  // A member the plan's organisation suspended is taken off like anyone, and never brought on by their place.
  const activeMember =
    teamMember &&
    (await mayHostSession(
      prisma,
      stagePlanOf(access),
      teamMember.expertProfileId,
    ));
  if (
    action === "revoke" &&
    ((activeMember && isPresenterRole(teamMember.role)) ||
      (await hostsTheRoom(access, targetUserId)))
  ) {
    return {
      error: "A host or co-presenter can't be taken off the stage.",
      reason: "target_is_host",
    };
  }
  if (!targetSeat && !activeMember && !(teamMember && action === "revoke")) {
    return {
      error: "Target user is not an active participant of this session.",
      reason: "target_not_participant",
    };
  }
  return null;
}

/**
 * An attendee takes back their own request to speak, so it leaves every host's list.
 * It changes no right: a request holds none. A viewer may not send call events, so the server does.
 */
export async function DELETE(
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
    const { userId, meetingId, access } = guard;
    const appointmentType = roomAppointmentType(access.appointment);
    if (appointmentType && !isOneToManyAppointmentType(appointmentType)) {
      return NextResponse.json(
        { error: "Stage moderation is only used for webinar and class rooms." },
        { status: 400 },
      );
    }
    const sent = await announceStageChange(
      toCallId(access.streamCallId ?? meetingId),
      userId,
      userId,
      "lower",
    );
    if (!sent) {
      return NextResponse.json(
        { error: "We couldn't tell the host. Please try again." },
        { status: 503 },
      );
    }
    return NextResponse.json({ lowered: true });
  } catch (error) {
    reportSentryError(error, { subsystem: "stream", op: "meetings.stage" });
    return NextResponse.json(
      { error: "We couldn't tell the host. Please try again." },
      { status: 500 },
    );
  }
}

/** The people a host brought on stage in this room, for the room's hosts. */
export async function GET(
  _req: NextRequest,
  { params }: { params: Promise<{ meetingId: string }> },
) {
  try {
    const guard = await guardMeetingRoute(params, "admit to");
    if (!guard.ok) return guard.response;
    const { userId, meetingId, access } = guard;
    const refusal = stageRefusal(access, userId, meetingId);
    if (refusal) return refusal;
    const userIds = await readStageHolders(
      toCallId(access.streamCallId ?? meetingId),
    );
    return NextResponse.json({ userIds });
  } catch (error) {
    reportSentryError(error, {
      subsystem: "stream",
      op: "meetings.stage.list",
    });
    return NextResponse.json(
      { error: "Could not read who is on stage. Please try again." },
      { status: 500 },
    );
  }
}

/**
 * Brings an attendee on stage or takes them off, for any host of a webinar or class room.
 * A grant sits on top of the `viewer` role and lasts for the call; the people who run the room are never revoked.
 */
export async function POST(
  req: NextRequest,
  { params }: { params: Promise<{ meetingId: string }> },
) {
  let meetingIdForLog: string | undefined;
  try {
    const guard = await guardMeetingRoute(
      params,
      "admit to",
      meetingStageLimiter,
    );
    if (!guard.ok) return guard.response;
    const { userId, meetingId, access } = guard;
    meetingIdForLog = meetingId;

    const refusal = stageRefusal(access, userId, meetingId);
    if (refusal) return refusal;

    const rawBody = await req.json().catch(() => null);
    const parsed = stageRequestSchema.safeParse(rawBody);
    if (!parsed.success) {
      return NextResponse.json(
        {
          error: "Invalid stage permission request.",
          details: parsed.error.issues,
        },
        { status: 400 },
      );
    }

    const { targetUserId, action } = parsed.data;
    const refuseTarget = () => stageTargetRefusal(access, targetUserId, action);
    const targetRefusal = await refuseTarget();
    if (targetRefusal) return NextResponse.json(targetRefusal, { status: 403 });
    // Anyone on stage of a recordable session may end up in its recording, so they say yes first.
    const needsConsent =
      action === "grant" &&
      isRecordingEnabledForAppointment(access.appointment);
    // The host never hears whose answer is missing; the person is asked when they raise their hand.
    const notReady = () =>
      NextResponse.json(
        {
          error:
            "This person can't come on stage right now. Ask them to raise their hand again.",
          reason: "target_not_ready",
        },
        { status: 409 },
      );
    const mayBeHeard = async () =>
      !needsConsent || (await allowsRecording(access.meetingId, targetUserId));
    if (!(await mayBeHeard())) return notReady();
    const permissions =
      parsed.data.permissions ??
      (action === "revoke"
        ? [...STREAM_PUBLISH_PERMISSIONS]
        : ["send-audio", "send-video"]);
    const resolvedCallId = toCallId(access.streamCallId ?? meetingId);

    const permissionPayload =
      action === "grant"
        ? { user_id: targetUserId, grant_permissions: permissions }
        : { user_id: targetUserId, revoke_permissions: permissions };

    assertValidUpdateUserPermissions(permissionPayload);

    const plan = teamPlanOf(access.appointment);
    // A seat or team place that changed while the write was out, or can't be read, decides over it.
    const recheckTarget = async () => {
      try {
        const refusal = await refuseTarget();
        if (refusal && plan) await revokeCollaboratorAccess(plan, targetUserId);
        return refusal;
      } catch (error) {
        if (plan) await revokeCollaboratorAccess(plan, targetUserId);
        throw error;
      }
    };
    // A no saved while the grant was out, or an answer that can't be read, takes it back.
    const recheckConsent = async () => {
      if (await mayBeHeard().catch(() => false)) return true;
      await silenceOrStop(access.meetingId, resolvedCallId, targetUserId);
      return false;
    };
    // A class keeps its own list of who may be heard, which a lock takes everyone off.
    const seats = classRoomSeats(access.appointment);
    const takesAll =
      action === "revoke" &&
      STREAM_PUBLISH_PERMISSIONS.every((right) => permissions.includes(right));
    const retired =
      seats !== null && takesAll
        ? await retireClassVoice(access.meetingId, targetUserId)
        : null;
    const roomChanged = () =>
      NextResponse.json(
        {
          error:
            "The room changed while you let this person speak. Please try again.",
          reason: "room_changed",
        },
        { status: 409 },
      );
    const claim =
      seats !== null &&
      action === "grant" &&
      !(await heardByRole(access)).has(targetUserId)
        ? await claimClassVoice({
            meetingId: access.meetingId,
            userId: targetUserId,
            seats,
            byHost: true,
          })
        : null;
    // Another grant to this person is still on its way, or their silence was just refused.
    if (claim === "busy" || claim === "locked") return roomChanged();
    const voice = claim;
    // Someone a lock could not silence, whom a host lets only share their screen, gives up sound and picture with it.
    const onlyShares =
      voice !== null &&
      !voice.wasListed &&
      permissions.every((right) => right === "screenshare");
    const dropVoice = async () => {
      if (voice) await dropClassVoice(voice);
    };
    // Listed before the grant, so a recording's start never meets a voice it does not know of.
    if (action === "grant") {
      try {
        await addStageHolder(resolvedCallId, targetUserId);
      } catch (error) {
        await dropVoice();
        throw error;
      }
    }
    // Held up too long, or the room was reopened as another call meanwhile.
    if (
      voice &&
      (!maySendGrant(voice) || toCallId(voice.streamCallId) !== resolvedCallId)
    ) {
      await dropVoice();
      return roomChanged();
    }
    try {
      await withStreamCircuitBreaker(async () => {
        const call = getStreamVideoClient().video.call(
          STREAM_CALL_TYPE,
          resolvedCallId,
        );
        await call.updateUserPermissions({
          ...permissionPayload,
          ...(onlyShares && {
            revoke_permissions: ["send-audio", "send-video"],
          }),
        });
      });
      if (onlyShares) {
        await muteConnected(resolvedCallId, [targetUserId], false);
      }
      await retired?.confirmed();
    } catch (error) {
      await dropVoice();
      await recheckTarget();
      await recheckConsent();
      throw error;
    }
    const lateRefusal = await recheckTarget();
    if (lateRefusal) {
      await dropVoice();
      await removeStageHolder(resolvedCallId, targetUserId);
      return NextResponse.json(lateRefusal, { status: 403 });
    }
    if (!(await recheckConsent())) {
      await dropVoice();
      return notReady();
    }
    if (voice && !(await confirmClassVoice(voice))) {
      await dropVoice();
      return roomChanged();
    }
    // Whoever keeps one of the rights is still on stage.
    if (takesAll) {
      await removeStageHolder(resolvedCallId, targetUserId);
    }
    await announceStageChange(
      resolvedCallId,
      userId,
      targetUserId,
      action,
      permissions,
    );

    streamLogger.info("Updated attendee stage permissions", {
      hostUserId: userId,
      targetUserId,
      action,
      permissions,
      meetingId: resolvedCallId,
    });

    return NextResponse.json({
      updated: true,
      callId: resolvedCallId,
      targetUserId,
      action,
      permissions,
    });
  } catch (error) {
    if (error instanceof StreamUnavailableError) {
      streamLogger.warn(
        "Meeting stage update unavailable — Stream circuit open",
        {
          meetingId: meetingIdForLog,
        },
      );
      return NextResponse.json(
        { error: "Video is temporarily unavailable. Please try again." },
        { status: 503 },
      );
    }

    reportSentryError(error, { subsystem: "stream", op: "meetings.stage" });
    streamLogger.error("Failed to update stage permissions", error);
    return NextResponse.json(
      { error: "Could not update stage permissions. Please try again." },
      { status: 500 },
    );
  }
}
