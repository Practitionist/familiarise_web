import prisma from "@/lib/prisma";
import { withExtraSessions } from "@/lib/booking/extra-sessions";
import {
  liveParticipant,
  NOT_COLLABORATOR_ROW,
} from "@/lib/booking/participants";
import {
  livePlanAppointmentsWhere,
  type PlanRef,
} from "@/lib/collaborators/team";
import { MAX_CALL_DURATION_MS } from "@/lib/meetings/duration-cap";
import {
  getStreamVideoClient,
  isExpectedStreamError,
} from "@/lib/stream-client";
import { CALL_MEMBER_ROLE, STREAM_CALL_TYPE } from "@/lib/stream/call-cid";
import { STREAM_PUBLISH_PERMISSIONS } from "@/lib/stream/video-contracts";

type OpenRoom = { streamCallId: string; seated: boolean };

/**
 * The plan's rooms that can still be joined, its extra sessions' included. Room rule: any live row
 * on the class or webinar that is not the collaborator's own marks the room `seated`, and keeps them in it.
 */
async function openRooms(ref: PlanRef, userId: string): Promise<OpenRoom[]> {
  const occurrences = await prisma.appointmentOccurrence.findMany({
    where: {
      deletedAt: null,
      endsAt: { gt: new Date(Date.now() - MAX_CALL_DURATION_MS) },
      appointment: withExtraSessions(livePlanAppointmentsWhere(ref)),
      meeting: { is: { endedAt: null } },
    },
    select: {
      appointmentId: true,
      appointment: { select: { extraOfAppointmentId: true } },
      meeting: { select: { streamCallId: true } },
    },
  });
  if (occurrences.length === 0) return [];
  const rooms = occurrences.map(({ appointmentId, appointment, meeting }) => ({
    seatedOn: appointment.extraOfAppointmentId ?? appointmentId,
    meeting,
  }));
  const seats = await prisma.appointmentParticipant.findMany({
    where: {
      ...liveParticipant(userId),
      ...NOT_COLLABORATOR_ROW,
      appointmentId: { in: rooms.map((room) => room.seatedOn) },
    },
    select: { appointmentId: true },
  });
  const seated = new Set(seats.map((seat) => seat.appointmentId));
  return rooms.flatMap(({ seatedOn, meeting }) =>
    meeting
      ? [
          {
            streamCallId: meeting.streamCallId,
            seated: seated.has(seatedOn),
          },
        ]
      : [],
  );
}

type VideoCall = ReturnType<
  ReturnType<typeof getStreamVideoClient>["video"]["call"]
>;

/** `unfinished`: a write was not started because the deadline had passed. */
type RoomOutcome = "left" | "failed" | "unfinished";

/**
 * A seat holder stays in the room as a plain, muted member; anyone else is
 * removed, muted and dropped. Starts no write after `deadlineMs`; a write
 * already sent that failed makes the room `failed`.
 */
async function removeFromRoom(
  call: VideoCall,
  userId: string,
  seated: boolean,
  deadlineMs: number,
): Promise<RoomOutcome> {
  const mute = () =>
    call.updateUserPermissions({
      user_id: userId,
      revoke_permissions: [...STREAM_PUBLISH_PERMISSIONS],
    });
  const writes = seated
    ? [
        () =>
          call.updateCallMembers({
            update_members: [{ user_id: userId, role: CALL_MEMBER_ROLE }],
          }),
        mute,
      ]
    : [
        () => call.updateCallMembers({ remove_members: [userId] }),
        mute,
        () => call.kickUser({ user_id: userId }),
      ];
  let outcome: RoomOutcome = "left";
  for (const write of writes) {
    if (Date.now() >= deadlineMs) {
      return outcome === "failed" ? outcome : "unfinished";
    }
    try {
      await write();
    } catch (error) {
      if (!isExpectedStreamError(error)) outcome = "failed";
    }
  }
  return outcome;
}

/** Takes the user out of every open room of the plan; returns what is still owed. */
async function removeFromOpenRooms(
  ref: PlanRef,
  userId: string,
  deadlineMs: number,
): Promise<string[]> {
  if (Date.now() >= deadlineMs) return ["time budget spent before calls"];
  let rooms: OpenRoom[];
  try {
    rooms = await openRooms(ref, userId);
  } catch {
    return ["call lookup failed"];
  }
  if (rooms.length === 0) return [];
  const count = { left: 0, failed: 0, unfinished: 0 };
  try {
    const { video } = getStreamVideoClient();
    for (const room of rooms) {
      const call = video.call(STREAM_CALL_TYPE, room.streamCallId);
      count[await removeFromRoom(call, userId, room.seated, deadlineMs)]++;
    }
  } catch {
    return ["video client unavailable"];
  }
  const owed: string[] = [];
  if (count.failed > 0) {
    owed.push(`${count.failed} of ${rooms.length} calls not left`);
  }
  if (count.unfinished > 0) {
    owed.push(
      `${count.unfinished} of ${rooms.length} calls not finished within the time budget`,
    );
  }
  return owed;
}

/**
 * Ends what a collaboration granted in the plan's open rooms; its chat is the
 * chat reconciler's, marked in the ending transaction. A paid learner seat keeps
 * its place in the room. Starts no Stream call after `deadlineMs`. Returns the
 * error to record, or null when nothing is left.
 */
export async function driveCollaboratorRevocation(
  ref: PlanRef,
  userId: string,
  deadlineMs: number,
): Promise<string | null> {
  const owed = await removeFromOpenRooms(ref, userId, deadlineMs);
  return owed.length === 0 ? null : owed.join("; ");
}
