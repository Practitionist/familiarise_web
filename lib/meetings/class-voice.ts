/**
 * Who may be heard in a class room. Postgres decides and Stream follows: a learner is on
 * `Meeting.speakingUserIds` before Stream is told to let them speak, and is looked up there again once
 * it has. A lock takes everyone off that list first and their voices second, so whichever of a lock and
 * a grant finishes last sees the other. Until Stream confirms a voice, a `CLASS_VOICE_CHECK` order in the
 * revocation outbox owes it to the sweep. Explained in `docs/stream/20-video/04-in-the-room.md`.
 */

import prisma from "@/lib/prisma";
import { isPresenterRole, isSpeakingCrew } from "@/lib/collaborators/roles";
import { currentTeam, teamPlanOf } from "@/lib/collaborators/team";
import { barredFromHosting } from "@/lib/enterprise/membership-guards";
import { effectiveMaxParticipants } from "@/lib/events/capacity";
import type { MeetingRouteGrant } from "@/lib/meetings/route-guard";
import { roomAppointmentType } from "@/lib/meetings/room-type";
import { removeStageHolder } from "@/lib/meetings/stage-holders";
import {
  getStreamVideoClient,
  isExpectedStreamError,
  streamHttpStatus,
  withStreamCircuitBreaker,
} from "@/lib/stream-client";
import { streamLogger } from "@/lib/stream-logger";
import { mapBounded } from "@/lib/stream/batch";
import { STREAM_CALL_TYPE, toCallId } from "@/lib/stream/call-cid";
import {
  connectedAmong,
  LiveRoomUnavailableError,
  setPublishRights,
} from "@/lib/stream/live-voices";
import {
  lockRecordingRoom,
  userIdsOfProfiles,
} from "@/lib/stream/recording-consent";
import { silenceOrStop } from "@/lib/stream/recording-stop";
import { hostProfileIds } from "@/lib/stream/recording-utils";
import {
  orderVoiceCheck,
  orderVoiceChecksInTx,
  settleVoiceChecks,
  voiceChecksOwed,
} from "@/lib/stream/revocation-intents";
import { SYSTEM_VIDEO_USER_ID } from "@/lib/stream/system-users";

type RoomAccess = MeetingRouteGrant["access"];

/** A class with more seats than this starts locked. */
export const OPEN_ROOM_MAX_SEATS = 30;

/** The seats of the class whose room this is, an extra session's being its class's; null in any other room. */
export function classRoomSeats(
  appointment: RoomAccess["appointment"],
): number | null {
  const { class: classEvent } = appointment;
  if (roomAppointmentType(appointment) !== "CLASS" || !classEvent) return null;
  return effectiveMaxParticipants(classEvent, classEvent.classPlan);
}

const isLockedBySeats = (seats: number) => seats > OPEN_ROOM_MAX_SEATS;

/** Whether the room is locked now; until someone settles it, its seats decide. */
export async function readRoomLock(
  meetingId: string,
  seats: number,
): Promise<boolean> {
  const { isRoomLocked } = await prisma.meeting.findUniqueOrThrow({
    where: { id: meetingId },
    select: { isRoomLocked: true },
  });
  return isRoomLocked ?? isLockedBySeats(seats);
}

/** Everyone heard in this room by their call role: its hosts, presenters and speaking crew, unless their organisation suspended them. */
export async function heardByRole(access: RoomAccess): Promise<Set<string>> {
  const plan = teamPlanOf(access.appointment);
  const [hosts, team] = await Promise.all([
    userIdsOfProfiles(
      hostProfileIds(access.appointment, access.occurrence?.expertProfileId),
    ),
    plan ? currentTeam(prisma, plan) : [],
  ]);
  const heard = new Set([
    ...hosts,
    ...team
      .filter(({ role }) => isPresenterRole(role) || isSpeakingCrew(role))
      .map(({ userId }) => userId),
  ]);
  const barred = await barredFromHosting(
    prisma,
    access.appointment.class?.classPlan,
    [...heard],
  );
  return new Set([...heard].filter((userId) => !barred.has(userId)));
}

/** One learner's place among the voices of a room, from before Stream is told until it is confirmed. */
export interface VoiceClaim {
  meetingId: string;
  streamCallId: string;
  userId: string;
  generation: Date;
}

/**
 * Puts a learner among those who may be heard, or answers null when the room is locked and no host
 * asked for them. One conditional statement, so a full class pressing at once does not queue on the row.
 * The first voice also settles the lock, so a later change of seats never locks a room with people speaking.
 */
export async function claimClassVoice(room: {
  meetingId: string;
  userId: string;
  seats: number;
  byHost: boolean;
}): Promise<VoiceClaim | null> {
  const { meetingId, userId, seats, byHost } = room;
  // Ordered first, so a lock that sees this voice also sees that its grant may still be on its way.
  const generation = await orderVoiceCheck(meetingId, userId);
  const lockedBySeats = isLockedBySeats(seats);
  const [claimed] = await prisma.$queryRaw<{ streamCallId: string }[]>`
    UPDATE "Meeting"
    SET "isRoomLocked" = COALESCE("isRoomLocked", ${lockedBySeats}),
        "speakingUserIds" = array_append(array_remove("speakingUserIds", ${userId}::uuid), ${userId}::uuid),
        "updatedAt" = now()
    WHERE "id" = ${meetingId}::uuid
      AND (${byHost} OR NOT COALESCE("isRoomLocked", ${lockedBySeats}))
    RETURNING "streamCallId"`;
  return claimed ? { meetingId, userId, generation, ...claimed } : null;
}

/** Takes a learner off the list; a grant on its way to them then gives way to this. */
export async function forgetClassVoice(
  meetingId: string,
  userId: string,
): Promise<void> {
  await prisma.$executeRaw`
    UPDATE "Meeting"
    SET "speakingUserIds" = array_remove("speakingUserIds", ${userId}::uuid), "updatedAt" = now()
    WHERE "id" = ${meetingId}::uuid`;
}

/**
 * Whether a voice Stream has just given may stay. The row lock and the settled order are one statement,
 * so a lock either took this person off before, or comes after and owes their voice itself.
 */
export async function confirmClassVoice(claim: VoiceClaim): Promise<boolean> {
  const { meetingId, userId, generation } = claim;
  const [answer] = await prisma.$queryRaw<{ kept: boolean }[]>`
    WITH room AS (
      SELECT 1 FROM "Meeting"
      WHERE "id" = ${meetingId}::uuid AND ${userId}::uuid = ANY("speakingUserIds")
      FOR SHARE
    ), settled AS (
      UPDATE "StreamRevocationOutbox"
      SET "status" = 'SENT', "completedAt" = now(), "updatedAt" = now()
      WHERE "kind" = 'CLASS_VOICE_CHECK' AND "planId" = ${meetingId}
        AND "userId" = ${userId}::uuid AND "nextRetryAt" = ${generation}
        AND "status" <> 'SENT' AND EXISTS (SELECT 1 FROM room)
      RETURNING 1
    )
    SELECT EXISTS (SELECT 1 FROM room) AS kept`;
  return answer.kept;
}

const roomCall = (streamCallId: string) =>
  getStreamVideoClient().video.call(STREAM_CALL_TYPE, toCallId(streamCallId));

const isGone = (error: unknown) =>
  isExpectedStreamError(
    error instanceof LiveRoomUnavailableError ? error.cause : error,
  );

const reason = (error: unknown) =>
  error instanceof Error ? error.message : String(error);

/**
 * Whether Stream refused the write because this person has never been in this call, as after a reopen:
 * then it holds no right of theirs, and only the join route can let them in.
 */
async function isStranger(
  streamCallId: string,
  userId: string,
  error: unknown,
): Promise<boolean> {
  if (streamHttpStatus(error) !== 400) return false;
  try {
    const { members } = await withStreamCircuitBreaker(() =>
      roomCall(streamCallId).queryMembers({
        filter_conditions: { user_id: userId },
        limit: 1,
      }),
    );
    return members.length === 0;
  } catch {
    return false;
  }
}

/**
 * Takes these people's microphone, camera and screen at Stream: the right first, so nobody can unmute,
 * then what they were sending. Answers those Stream has not confirmed. A call Stream no longer has holds nobody.
 */
async function takeVoices(
  streamCallId: string,
  userIds: readonly string[],
): Promise<Set<string>> {
  const unconfirmed = new Set<string>();
  const failed = (ids: readonly string[], error: unknown) => {
    streamLogger.warn("Stream did not confirm a silence in a class room", {
      streamCallId,
      people: ids.length,
      error: reason(error),
    });
    for (const id of ids) unconfirmed.add(id);
  };
  await mapBounded([...userIds], async (userId) => {
    try {
      await setPublishRights(streamCallId, userId, false);
    } catch (error) {
      if (!(await isStranger(streamCallId, userId, error))) {
        failed([userId], error);
      }
    }
  });
  const revoked = userIds.filter((id) => !unconfirmed.has(id));
  if (revoked.length === 0) return unconfirmed;
  try {
    const connected = await connectedAmong(streamCallId, revoked);
    if (connected.size > 0) {
      await withStreamCircuitBreaker(() =>
        roomCall(streamCallId).muteUsers({
          user_ids: [...connected],
          audio: true,
          video: true,
          screenshare: true,
          screenshare_audio: true,
          muted_by_id: SYSTEM_VIDEO_USER_ID,
        }),
      );
    }
  } catch (error) {
    if (!isGone(error)) failed(revoked, error);
  }
  await Promise.all(
    revoked
      .filter((id) => !unconfirmed.has(id))
      .map((id) => removeStageHolder(streamCallId, id)),
  );
  return unconfirmed;
}

/**
 * Takes back a claimed voice, whether or not its grant landed. Never throws: what Stream does not
 * confirm stays ordered, and a recording this person has not allowed stops.
 */
export async function dropClassVoice(claim: VoiceClaim): Promise<void> {
  const { meetingId, streamCallId, userId, generation } = claim;
  try {
    const unconfirmed = await takeVoices(streamCallId, [userId]);
    await forgetClassVoice(meetingId, userId);
    if (unconfirmed.size === 0) {
      await settleVoiceChecks(meetingId, [userId], generation);
      return;
    }
    await silenceOrStop(meetingId, streamCallId, userId);
  } catch (error) {
    streamLogger.warn("A class voice waits for the sweep to take it", {
      meetingId,
      error: reason(error),
    });
  }
}

export interface RoomLockChange {
  changed: boolean;
  /** Learners Stream has not confirmed as silent. */
  stillHeard: string[];
}

/** Unlocking lets learners ask again; it gives nobody a voice. */
export async function unlockClassRoom(
  meetingId: string,
  seats: number,
): Promise<RoomLockChange> {
  const { count } = await prisma.meeting.updateMany({
    where: {
      id: meetingId,
      OR: [
        { isRoomLocked: true },
        ...(isLockedBySeats(seats) ? [{ isRoomLocked: null }] : []),
      ],
    },
    data: { isRoomLocked: false },
  });
  return { changed: count > 0, stillHeard: [] };
}

/**
 * Locks the room and silences every learner who may be heard in it; `exempt` are heard by their role.
 * A room that is locked already keeps whoever a host has brought on since, and tries again whoever is still owed.
 */
export async function lockClassRoom(
  meetingId: string,
  seats: number,
  exempt: ReadonlySet<string>,
): Promise<RoomLockChange> {
  const { changed, streamCallId, silence, generation } =
    await prisma.$transaction(async (tx) => {
      await lockRecordingRoom(tx, meetingId);
      const room = await tx.meeting.findUniqueOrThrow({
        where: { id: meetingId },
        select: {
          streamCallId: true,
          isRoomLocked: true,
          speakingUserIds: true,
        },
      });
      const speaking = new Set(room.speakingUserIds);
      if (room.isRoomLocked ?? isLockedBySeats(seats)) {
        const owed = await voiceChecksOwed(tx, meetingId);
        return {
          changed: false,
          streamCallId: room.streamCallId,
          silence: owed.filter((id) => !speaking.has(id) && !exempt.has(id)),
          generation: null,
        };
      }
      const silence = [...speaking].filter((id) => !exempt.has(id));
      await tx.meeting.update({
        where: { id: meetingId },
        data: {
          isRoomLocked: true,
          speakingUserIds: {
            set: [...speaking].filter((id) => exempt.has(id)),
          },
        },
      });
      return {
        changed: true,
        streamCallId: room.streamCallId,
        silence,
        generation: await orderVoiceChecksInTx(tx, meetingId, silence),
      };
    });
  const unconfirmed = await takeVoices(streamCallId, silence);
  if (generation) {
    await settleVoiceChecks(
      meetingId,
      silence.filter((id) => !unconfirmed.has(id)),
      generation,
    );
  }
  return { changed, stillHeard: [...unconfirmed] };
}

/**
 * The sweep's turn at a voice nobody confirmed: its request died, or Stream refused the silence. It is
 * taken, and the learner may ask again. Returns the error to record, or null once nobody can be heard.
 */
export async function takeUnconfirmedVoice(
  meetingId: string,
  userId: string,
): Promise<string | null> {
  const room = await prisma.meeting.findUnique({
    where: { id: meetingId },
    select: { streamCallId: true },
  });
  if (!room) return null;
  await forgetClassVoice(meetingId, userId);
  const unconfirmed = await takeVoices(room.streamCallId, [userId]);
  if (unconfirmed.size === 0) return null;
  try {
    const { call } = await withStreamCircuitBreaker(() =>
      roomCall(room.streamCallId).get(),
    );
    if (call.ended_at) return null;
  } catch (error) {
    if (isGone(error)) return null;
  }
  return "Stream has not confirmed that a class learner is silent";
}
