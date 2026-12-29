/**
 * Who may be heard in a class room. Postgres decides and Stream follows: a learner is on
 * `Meeting.speakingUserIds` before Stream is told to let them speak, and is looked up there again once
 * it has. A lock takes everyone off that list first and their voices second, so whichever of a lock and
 * a grant finishes last sees the other. Until Stream confirms a voice, a `CLASS_VOICE_CHECK` order in the
 * revocation outbox owes it to the sweep. Explained in `docs/stream/20-video/04-in-the-room.md`.
 */

import prisma, { type Tx } from "@/lib/prisma";
import { isPresenterRole, isSpeakingCrew } from "@/lib/collaborators/roles";
import { currentTeam, teamPlanOf } from "@/lib/collaborators/team";
import { barredFromHosting } from "@/lib/enterprise/membership-guards";
import { effectiveMaxParticipants } from "@/lib/events/capacity";
import { resolveMeetingAccess } from "@/lib/meetings/access";
import type { MeetingRouteGrant } from "@/lib/meetings/route-guard";
import { createRunFailureReporter } from "@/lib/observability/run-failures";
import { roomAppointmentType } from "@/lib/meetings/room-type";
import {
  readStageHolders,
  removeStageHolder,
} from "@/lib/meetings/stage-holders";
import {
  getStreamVideoClient,
  isExpectedStreamError,
  streamHttpStatus,
} from "@/lib/stream-client";
import { streamLogger } from "@/lib/stream-logger";
import { mapBounded, STREAM_VIDEO_TIMEOUT_MS } from "@/lib/stream/batch";
import { STREAM_CALL_TYPE, toCallId } from "@/lib/stream/call-cid";
import {
  askStream,
  connectedAmong,
  LiveRoomUnavailableError,
  setPublishRights,
  type SweepRun,
} from "@/lib/stream/live-voices";
import {
  lockRecordingRoom,
  userIdsOfProfiles,
} from "@/lib/stream/recording-consent";
import { silenceOrStop } from "@/lib/stream/recording-stop";
import { hostProfileIds } from "@/lib/stream/recording-utils";
import {
  orderVoiceChecksInTx,
  settleVoiceChecks,
  voiceCheckDue,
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
  /** Whether they were among the voices already; if not, any sound of theirs is one a lock could not take. */
  wasListed: boolean;
  generation: Date;
  /** Before the order was written, so a grant's age is never judged too young. */
  claimedAt: number;
}

/** A claim older than this no longer sends its grant to Stream. */
const GRANT_START_MS = 5_000;
/** A voice check younger than this may belong to a grant Stream has not answered yet: one that started in time and ran until it timed out. */
const GRANT_IN_FLIGHT_SECONDS =
  (GRANT_START_MS + STREAM_VIDEO_TIMEOUT_MS) / 1_000;

/** Whether this grant may still be sent; later than that, another may own the learner's order. */
export const maySendGrant = (claim: VoiceClaim) =>
  Date.now() - claim.claimedAt < GRANT_START_MS;

/**
 * Puts a learner among those who may be heard, with the order that owes their voice to the sweep.
 * `locked`: no host asked for them and the room is locked. `busy`: another grant to them may still be on
 * its way, or a silence was just refused, so each order has one owner. Neither writes anything.
 * One statement, so a lock that sees the voice also sees its order and a full class pressing at once never
 * holds the row across a round trip. The conflict clause judges the newest order, which this statement's
 * snapshot may not show. The first voice settles the lock, so more seats later lock nobody out.
 */
export async function claimClassVoice(room: {
  meetingId: string;
  userId: string;
  seats: number;
  byHost: boolean;
}): Promise<VoiceClaim | "locked" | "busy"> {
  const { meetingId, userId, seats, byHost } = room;
  const claimedAt = Date.now();
  const generation = voiceCheckDue();
  const lockedBySeats = isLockedBySeats(seats);
  const [answer] = await prisma.$queryRaw<
    {
      streamCallId: string;
      wasListed: boolean;
      allowed: boolean;
      ordered: boolean;
    }[]
  >`
    WITH room AS (
      SELECT "streamCallId",
        COALESCE(${userId}::uuid = ANY("speakingUserIds"), false) AS "wasListed",
        (${byHost} OR NOT COALESCE("isRoomLocked", ${lockedBySeats})) AS allowed
      FROM "Meeting" WHERE "id" = ${meetingId}::uuid
      FOR UPDATE
    ), ordered AS (
      INSERT INTO "StreamRevocationOutbox"
        ("id", "kind", "planId", "userId", "nextRetryAt", "updatedAt")
      SELECT uuidv7(), 'CLASS_VOICE_CHECK', ${meetingId}, ${userId}::uuid,
        ${generation}::timestamptz, now()
      FROM room WHERE allowed
      ON CONFLICT ("kind", "planId", "userId")
        WHERE "erasureRequestId" IS NULL AND "status" <> 'SENT'
      DO UPDATE SET "status" = 'PENDING', "attempts" = 0, "lastError" = NULL,
        "nextRetryAt" = EXCLUDED."nextRetryAt", "updatedAt" = now()
      WHERE "StreamRevocationOutbox"."status" <> 'PENDING'
        OR "StreamRevocationOutbox"."updatedAt"
          < now() - make_interval(secs => ${GRANT_IN_FLIGHT_SECONDS}::float8)
      RETURNING 1
    ), listed AS (
      UPDATE "Meeting"
      SET "isRoomLocked" = COALESCE("isRoomLocked", ${lockedBySeats}),
        "speakingUserIds" = array_append(array_remove("speakingUserIds", ${userId}::uuid), ${userId}::uuid),
        "updatedAt" = now()
      WHERE "id" = ${meetingId}::uuid AND EXISTS (SELECT 1 FROM ordered)
      RETURNING 1
    )
    SELECT "streamCallId", "wasListed", allowed, EXISTS (SELECT 1 FROM ordered) AS ordered
    FROM room`;
  if (!answer) throw new Error("the meeting is gone");
  if (!answer.allowed) return "locked";
  if (!answer.ordered) return "busy";
  return {
    meetingId,
    userId,
    generation,
    claimedAt,
    streamCallId: answer.streamCallId,
    wasListed: answer.wasListed,
  };
}

/** Takes a learner off the list; a grant on its way to them then gives way to this. */
const forgetClassVoice = (db: Tx, meetingId: string, userId: string) =>
  db.$executeRaw`
    UPDATE "Meeting"
    SET "speakingUserIds" = array_remove("speakingUserIds", ${userId}::uuid), "updatedAt" = now()
    WHERE "id" = ${meetingId}::uuid`;

/**
 * Before a host takes a learner off stage: they leave the list and their silence is ordered together,
 * so a lock or the sweep still finds them if Stream refuses. Call `confirmed` once Stream took the revoke.
 */
export async function retireClassVoice(
  meetingId: string,
  userId: string,
): Promise<{ confirmed: () => Promise<void> }> {
  const generation = await prisma.$transaction(async (tx) => {
    await lockRecordingRoom(tx, meetingId);
    await forgetClassVoice(tx, meetingId, userId);
    return orderVoiceChecksInTx(tx, meetingId, [userId]);
  });
  return {
    confirmed: () => settleVoiceChecks(meetingId, [userId], generation),
  };
}

/**
 * Takes a learner off the list while their order is still the caller's `generation`, in one statement,
 * so a newer grant that wrote it again or settled it keeps its place. `listed` is as it was before.
 */
async function forgetOwnedVoice(
  meetingId: string,
  userId: string,
  generation: Date | null,
): Promise<{ streamCallId: string; owned: boolean; listed: boolean } | null> {
  const [room] = await prisma.$queryRaw<
    { streamCallId: string; owned: boolean; listed: boolean }[]
  >`
    WITH room AS (
      SELECT "streamCallId", ${userId}::uuid = ANY("speakingUserIds") AS listed
      FROM "Meeting" WHERE "id" = ${meetingId}::uuid
      FOR UPDATE
    ), owned AS (
      SELECT 1 FROM "StreamRevocationOutbox"
      WHERE "kind" = 'CLASS_VOICE_CHECK' AND "planId" = ${meetingId}
        AND "userId" = ${userId}::uuid AND "status" <> 'SENT'
        AND "nextRetryAt" IS NOT DISTINCT FROM ${generation}::timestamptz
        AND EXISTS (SELECT 1 FROM room)
      FOR UPDATE
    ), forgotten AS (
      UPDATE "Meeting"
      SET "speakingUserIds" = array_remove("speakingUserIds", ${userId}::uuid), "updatedAt" = now()
      WHERE "id" = ${meetingId}::uuid AND EXISTS (SELECT 1 FROM owned)
      RETURNING 1
    )
    SELECT "streamCallId", COALESCE(listed, false) AS listed,
      EXISTS (SELECT 1 FROM owned) AS owned
    FROM room`;
  return room ?? null;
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
  run?: SweepRun,
): Promise<boolean> {
  if (streamHttpStatus(error) !== 400) return false;
  try {
    const { members } = await askStream(
      () =>
        roomCall(streamCallId).queryMembers({
          filter_conditions: { user_id: userId },
          limit: 1,
        }),
      run,
    );
    return members.length === 0;
  } catch {
    return false;
  }
}

/** Stops what those of them who are in the call are sending now; the rights themselves are taken before. */
export async function muteConnected(
  streamCallId: string,
  userIds: readonly string[],
  withScreen: boolean,
  run?: SweepRun,
): Promise<void> {
  const connected = await connectedAmong(streamCallId, userIds, run);
  if (connected.size === 0) return;
  await askStream(
    () =>
      roomCall(streamCallId).muteUsers({
        user_ids: [...connected],
        audio: true,
        video: true,
        screenshare: withScreen,
        screenshare_audio: withScreen,
        muted_by_id: SYSTEM_VIDEO_USER_ID,
      }),
    run,
  );
}

/**
 * Takes these people's microphone, camera and screen at Stream: the right first, so nobody can unmute,
 * then what they were sending. Answers those Stream has not confirmed. A call Stream no longer has holds nobody.
 */
async function takeVoices(
  streamCallId: string,
  userIds: readonly string[],
  run?: SweepRun,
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
      await setPublishRights(streamCallId, userId, false, run);
    } catch (error) {
      if (!(await isStranger(streamCallId, userId, error, run))) {
        failed([userId], error);
      }
    }
  });
  const revoked = userIds.filter((id) => !unconfirmed.has(id));
  if (revoked.length === 0) return unconfirmed;
  try {
    await muteConnected(streamCallId, revoked, true, run);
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
 * Takes back a claimed voice, whether or not its grant landed, unless a newer grant to the same learner
 * stands. Never throws: what Stream does not confirm stays ordered, and a recording they have not allowed stops.
 */
export async function dropClassVoice(claim: VoiceClaim): Promise<void> {
  const { meetingId, streamCallId, userId } = claim;
  try {
    let { generation } = claim;
    // Unread, the voice is taken: silence is the safe side.
    const room = await forgetOwnedVoice(meetingId, userId, generation).catch(
      () => null,
    );
    if (room && !room.owned) {
      if (room.listed) return;
      // Nothing gives them a voice now and the newer order is settled, so this late grant needs its own.
      generation = await orderVoiceChecksInTx(prisma, meetingId, [userId]);
    }
    const unconfirmed = await takeVoices(streamCallId, [userId]);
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

/** Unlocking lets learners ask again; it gives nobody a voice. A host's choice is saved even where the seats already said so. */
export async function unlockClassRoom(
  meetingId: string,
  seats: number,
): Promise<RoomLockChange> {
  const open = (isRoomLocked: true | null) =>
    prisma.meeting.updateMany({
      where: { id: meetingId, isRoomLocked },
      data: { isRoomLocked: false },
    });
  const wasLocked = (await open(true)).count > 0;
  const wasUnsettled = (await open(null)).count > 0;
  return {
    changed: wasLocked || (wasUnsettled && isLockedBySeats(seats)),
    stillHeard: [],
  };
}

/** Who Stream may hold a stage grant for that Postgres does not know of; a list that can't be read holds up no lock. */
async function listedOnStage(streamCallId: string): Promise<string[]> {
  try {
    return await readStageHolders(streamCallId);
  } catch (error) {
    streamLogger.warn("A room is locked without its stage list", {
      streamCallId,
      error: reason(error),
    });
    return [];
  }
}

/**
 * Locks the room and silences every learner who may be heard in it; `exempt` are heard by their role.
 * A room that is locked already keeps whoever a host has brought on since, who is always on the list, and
 * tries again whoever is still owed or only on the stage list.
 */
export async function lockClassRoom({
  meetingId,
  streamCallId: seenCallId,
  seats,
  exempt,
}: {
  meetingId: string;
  streamCallId: string;
  seats: number;
  exempt: ReadonlySet<string>;
}): Promise<RoomLockChange> {
  const onStage = await listedOnStage(seenCallId);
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
      const { streamCallId } = room;
      const speaking = new Set(room.speakingUserIds);
      const owed = await voiceChecksOwed(tx, meetingId);
      if (room.isRoomLocked ?? isLockedBySeats(seats)) {
        if (room.isRoomLocked === null) {
          await tx.meeting.update({
            where: { id: meetingId },
            data: { isRoomLocked: true },
          });
        }
        const silence = [...new Set([...owed, ...onStage])].filter(
          (id) => !speaking.has(id) && !exempt.has(id),
        );
        return {
          changed: false,
          streamCallId,
          silence,
          generation: await orderVoiceChecksInTx(tx, meetingId, silence),
        };
      }
      const silence = [...new Set([...speaking, ...owed, ...onStage])].filter(
        (id) => !exempt.has(id),
      );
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
        streamCallId,
        silence,
        generation: await orderVoiceChecksInTx(tx, meetingId, silence),
      };
    });
  // One report for the whole room, however many voices Stream refuses to take.
  const failures = createRunFailureReporter("stream");
  const unconfirmed = await takeVoices(streamCallId, silence, { failures });
  failures.flush();
  await settleVoiceChecks(
    meetingId,
    silence.filter((id) => !unconfirmed.has(id)),
    generation,
  );
  return { changed, stillHeard: [...unconfirmed] };
}

/**
 * The sweep's turn at a voice nobody confirmed: its request died, or Stream refused the silence. It is
 * taken, and the learner may ask again. Does nothing once the order is no longer the `generation` the
 * sweep read, or once they are heard by their role, as a lock does. A role it can't read throws, so the order stays.
 * Returns the error to record, or null once nothing is left to take.
 */
export async function takeUnconfirmedVoice(
  meetingId: string,
  userId: string,
  generation: Date | null,
  run: SweepRun,
): Promise<string | null> {
  const access = await resolveMeetingAccess(meetingId, userId);
  if ("streamCallId" in access && (await heardByRole(access)).has(userId)) {
    return null;
  }
  const room = await forgetOwnedVoice(meetingId, userId, generation);
  if (!room?.owned) return null;
  const { streamCallId } = room;
  const unconfirmed = await takeVoices(streamCallId, [userId], run);
  if (unconfirmed.size === 0) return null;
  try {
    const { call } = await askStream(() => roomCall(streamCallId).get(), run);
    if (call.ended_at) return null;
  } catch (error) {
    if (isGone(error)) return null;
  }
  return "Stream has not confirmed that a class learner is silent";
}
