import prisma from "@/lib/prisma";
import { withExtraSessions } from "@/lib/booking/extra-sessions";
import {
  accountInStanding,
  liveParticipant,
  NOT_COLLABORATOR_ROW,
} from "@/lib/booking/participants";
import {
  livePlanAppointmentsWhere,
  planWhere,
  type PlanRef,
} from "@/lib/collaborators/team";
import { checkConsent } from "@/lib/compliance/dpdp";
import { PURPOSE_CODES } from "@/lib/compliance/purpose-codes";
import { mayHostSession } from "@/lib/enterprise/membership-guards";
import { collaboratorCallRole } from "@/lib/meetings/call-roles";
import { MAX_CALL_DURATION_MS } from "@/lib/meetings/duration-cap";
import {
  getStreamVideoClient,
  isExpectedStreamError,
} from "@/lib/stream-client";
import { STREAM_CALL_TYPE, VIEWER_CALL_ROLE } from "@/lib/stream/call-cid";
import { mustStaySilent } from "@/lib/stream/recording-consent";
import { settleVoice } from "@/lib/stream/recording-stop";
import { STREAM_PUBLISH_PERMISSIONS } from "@/lib/stream/video-contracts";

const PLAN_HOST = { organizationId: true, expertProfileId: true } as const;

/**
 * The call role the user's place on the plan's team earns, or null while they hold none:
 * an accepted collaboration, on which the plan's organisation has not suspended them.
 */
export async function teamCallRole(
  ref: PlanRef,
  userId: string,
): Promise<string | null> {
  const row = await prisma.collaborator.findFirst({
    where: {
      ...planWhere(ref),
      status: "ACCEPTED",
      expertProfile: { userId, deletedAt: null },
    },
    select: {
      role: true,
      expertProfileId: true,
      webinarPlan: { select: PLAN_HOST },
      classPlan: { select: PLAN_HOST },
    },
  });
  if (!row) return null;
  const plan = row.webinarPlan ?? row.classPlan;
  return (await mayHostSession(prisma, plan, row.expertProfileId))
    ? collaboratorCallRole(row.role)
    : null;
}

type OpenRoom = { meetingId: string; streamCallId: string; seated: boolean };

/**
 * The plan's rooms that can still be joined, its extra sessions' included. Room rule: any live row
 * on the class or webinar that is not the collaborator's own marks the room `seated`, and keeps them in it
 * while their account is in standing.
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
      meeting: { select: { id: true, streamCallId: true } },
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
      user: accountInStanding(),
      appointmentId: { in: rooms.map((room) => room.seatedOn) },
    },
    select: { appointmentId: true },
  });
  const seated = new Set(seats.map((seat) => seat.appointmentId));
  return rooms.flatMap(({ seatedOn, meeting }) =>
    meeting
      ? [
          {
            meetingId: meeting.id,
            streamCallId: meeting.streamCallId,
            seated: seated.has(seatedOn),
          },
        ]
      : [],
  );
}

/** An open room and the call role the person belongs there under; null when they belong out of it. */
type RoomPlace = Omit<OpenRoom, "seated"> & { role: string | null };

/** Where the person belongs in each open room as Postgres stands now: their team role, else their seat's. */
async function roomPlaces(ref: PlanRef, userId: string): Promise<RoomPlace[]> {
  const teamRole = await teamCallRole(ref, userId);
  // Only a removal goes ahead without consent; the join route asks for it before it admits anyone.
  if (
    teamRole &&
    !(await checkConsent({
      userId,
      purposeCode: PURPOSE_CODES.STREAM_DATA_PROCESSING,
    }))
  ) {
    return [];
  }
  const rooms = await openRooms(ref, userId);
  return rooms.map(({ seated, ...room }) => ({
    ...room,
    role: teamRole ?? (seated ? VIEWER_CALL_ROLE : null),
  }));
}

type VideoCall = ReturnType<
  ReturnType<typeof getStreamVideoClient>["video"]["call"]
>;

/** `unfinished`: a write was not started because the deadline had passed. */
type RoomOutcome = "done" | "failed" | "unfinished";

/**
 * Gives the person `role` in the room: publish is granted after a publishing role, unless a recording
 * they have not allowed runs, and taken back before `viewer`; without a role they are removed, muted and dropped. Starts no write after
 * `deadlineMs`; a write already sent that failed makes the room `failed`.
 */
async function placeInRoom(
  call: VideoCall,
  userId: string,
  { meetingId, streamCallId, role }: RoomPlace,
  deadlineMs: number,
): Promise<RoomOutcome> {
  const mute = () =>
    call.updateUserPermissions({
      user_id: userId,
      revoke_permissions: [...STREAM_PUBLISH_PERMISSIONS],
    });
  const setRole = (memberRole: string) => () =>
    call.updateCallMembers({
      update_members: [{ user_id: userId, role: memberRole }],
    });
  let writes: (() => Promise<unknown>)[];
  if (role === null) {
    writes = [
      () => call.updateCallMembers({ remove_members: [userId] }),
      mute,
      () => call.kickUser({ user_id: userId }),
    ];
  } else if (role === VIEWER_CALL_ROLE) {
    writes = [mute, setRole(role)];
  } else {
    writes = [
      // The role alone lets them be heard, so whoever must stay silent is muted before it.
      async () => {
        if (await mustStaySilent(meetingId, userId)) await mute();
      },
      setRole(role),
      () => settleVoice(meetingId, streamCallId, userId),
    ];
  }
  let outcome: RoomOutcome = "done";
  for (const write of writes) {
    if (Date.now() >= deadlineMs) {
      return outcome === "failed" ? outcome : "unfinished";
    }
    try {
      await write();
    } catch (error) {
      if (isExpectedStreamError(error)) continue;
      outcome = "failed";
      // An old role stays until its publish is gone: it is what the join route takes publish back on.
      if (role !== null) return outcome;
    }
  }
  return outcome;
}

/** Puts the person where they belong in these rooms; returns what is still owed. */
async function placeInRooms(
  rooms: RoomPlace[],
  userId: string,
  deadlineMs: number,
): Promise<string[]> {
  const count = { done: 0, failed: 0, unfinished: 0 };
  try {
    const { video } = getStreamVideoClient();
    for (const room of rooms) {
      const call = video.call(STREAM_CALL_TYPE, room.streamCallId);
      count[await placeInRoom(call, userId, room, deadlineMs)]++;
    }
  } catch {
    return ["video client unavailable"];
  }
  const owed: string[] = [];
  if (count.failed > 0) {
    owed.push(`${count.failed} of ${rooms.length} calls not updated`);
  }
  if (count.unfinished > 0) {
    owed.push(
      `${count.unfinished} of ${rooms.length} calls not finished within the time budget`,
    );
  }
  return owed;
}

/** Vendor passes one drive makes before it leaves a place that keeps changing to the sweep. */
const MAX_PASSES = 3;

/**
 * Brings the plan's open rooms in line with the person's place on its team: a place that ended is
 * taken back, down to their paid seat's, and one they hold is given. Postgres is read again after
 * the writes, and only an unchanged answer ends the drive. Its chat is the chat reconciler's.
 * Starts no Stream call after `deadlineMs`. Returns the error to record, or null when nothing is
 * left; `rearm` runs when the place changed and the drive could not settle it, since another
 * writer may have settled the intent this one is driving.
 */
export async function driveCollaboratorRevocation(
  ref: PlanRef,
  userId: string,
  deadlineMs: number,
  rearm: () => Promise<unknown> = async () => undefined,
): Promise<string | null> {
  if (Date.now() >= deadlineMs) return "time budget spent before calls";
  const written = new Map<string, string | null>();
  const owed: string[] = [];
  let passes = 0;
  for (;;) {
    let due: RoomPlace[];
    try {
      due = (await roomPlaces(ref, userId)).filter(
        (room) => written.get(room.streamCallId) !== room.role,
      );
    } catch {
      owed.push("call lookup failed");
      if (passes > 0) await rearm();
      break;
    }
    if (due.length === 0) {
      if (owed.length > 0 && passes > 1) await rearm();
      break;
    }
    if (passes === MAX_PASSES) {
      owed.push("the place kept changing during the drive");
      await rearm();
      break;
    }
    owed.push(...(await placeInRooms(due, userId, deadlineMs)));
    for (const room of due) written.set(room.streamCallId, room.role);
    passes++;
  }
  return owed.length === 0 ? null : owed.join("; ");
}
