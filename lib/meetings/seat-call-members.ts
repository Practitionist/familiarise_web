import prisma from "@/lib/prisma";
import { withExtraSessions } from "@/lib/booking/extra-sessions";
import { paidParticipant } from "@/lib/booking/participants";
import { readSessionsReturnedToSeats } from "@/lib/booking/session-number-refunds";
import {
  getStreamVideoClient,
  isStreamConfigured,
  streamErrorCode,
  streamHttpStatus,
  withStreamCircuitBreaker,
} from "@/lib/stream-client";
import { STREAM_CALL_TYPE, VIEWER_CALL_ROLE } from "@/lib/stream/call-cid";
import {
  assertValidUpdateCallMembers,
  assertValidUpdateUserPermissions,
  STREAM_PUBLISH_PERMISSIONS,
} from "@/lib/stream/video-contracts";
import { reportSentryError } from "@/lib/observability/report";

/** Stream answers at most this many members a read and takes no more in one write. */
const MEMBER_CHUNK = 100;

/**
 * Makes these seat holders viewers of one call. Someone who held another role loses their publish
 * right first and keeps that role when the revoke fails: it is what the join route takes publish
 * back on. Someone who is a viewer already is left alone, with any stage grant. `written` collects
 * everyone a write was sent for, whether or not it landed.
 */
async function addViewers(
  streamCallId: string,
  userIds: string[],
  written: Set<string>,
): Promise<void> {
  const call = getStreamVideoClient().video.call(
    STREAM_CALL_TYPE,
    streamCallId,
  );
  const failed: unknown[] = [];
  for (let i = 0; i < userIds.length; i += MEMBER_CHUNK) {
    const chunk = userIds.slice(i, i + MEMBER_CHUNK);
    const { members } = await call.queryMembers({
      filter_conditions: { user_id: { $in: chunk } },
      limit: MEMBER_CHUNK,
    });
    const roles = new Map(members.map((m) => [m.user_id, m.role]));
    const viewers: string[] = [];
    for (const userId of chunk) {
      if (roles.get(userId) === VIEWER_CALL_ROLE) continue;
      written.add(userId);
      if (roles.has(userId)) {
        const revoke = {
          user_id: userId,
          revoke_permissions: [...STREAM_PUBLISH_PERMISSIONS],
        };
        assertValidUpdateUserPermissions(revoke);
        try {
          await call.updateUserPermissions(revoke);
        } catch (error) {
          failed.push(error);
          continue;
        }
      }
      viewers.push(userId);
    }
    if (viewers.length === 0) continue;
    const payload = {
      update_members: viewers.map((user_id) => ({
        user_id,
        role: VIEWER_CALL_ROLE,
      })),
    };
    assertValidUpdateCallMembers(payload);
    await call.updateCallMembers(payload);
  }
  if (failed.length > 0) throw failed[0];
}

/**
 * Adds confirmed webinar or class attendees, as viewers, to the Stream calls already provisioned
 * for the appointment and its extra sessions, so their join skips the membership write. A class
 * session the seat got back in full, or is owed, is left out, as the join gate refuses it. A host or
 * team member who also holds a seat keeps their own call role, also one who came to it while this
 * wrote. Best effort and post-commit: a missing call is fine because the join route adds any member
 * the call lacks. The caller fences the seats.
 */
export async function addSeatHoldersToOpenCalls(
  appointmentId: string,
  userIds: string[],
): Promise<void> {
  if (userIds.length === 0) return;
  const meetings = await prisma.meeting.findMany({
    where: {
      endedAt: null,
      occurrence: {
        appointment: withExtraSessions({ id: appointmentId }),
        deletedAt: null,
      },
    },
    select: {
      streamCallId: true,
      occurrence: {
        select: {
          ordinal: true,
          appointment: { select: { classId: true } },
        },
      },
    },
  });
  if (meetings.length === 0) return;

  // Lazy: access-revocation reaches this module through the room drive.
  const { appointmentStaff, restoreTeamPlaces } =
    await import("@/lib/stream/access-revocation");
  const { staff, plan } = await appointmentStaff(appointmentId);
  const attendeeIds = userIds.filter((userId) => !staff.has(userId));
  if (attendeeIds.length === 0) return;

  const sessionReturned = meetings.some((m) => m.occurrence.appointment.classId)
    ? await readSessionsReturnedToSeats(prisma, appointmentId, attendeeIds)
    : () => false;
  const written = new Set<string>();
  const results = await Promise.allSettled(
    meetings.map(({ streamCallId, occurrence }) =>
      withStreamCircuitBreaker(() =>
        addViewers(
          streamCallId,
          // An extra session's number is its own, so no class session's refund closes it.
          occurrence.appointment.classId
            ? attendeeIds.filter(
                (userId) => !sessionReturned(userId, occurrence.ordinal),
              )
            : attendeeIds,
          written,
        ),
      ),
    ),
  );
  if (plan) await restoreTeamPlaces(plan, [...written]);
  const failures = results.filter(
    (result): result is PromiseRejectedResult =>
      result.status === "rejected" &&
      !(
        streamHttpStatus(result.reason) === 404 &&
        streamErrorCode(result.reason) === 16
      ),
  );
  if (failures.length > 0) {
    reportSentryError(failures[0].reason, {
      subsystem: "stream",
      op: "seatCallMembers",
      extra: { appointmentId, failed: failures.length },
    });
  }
}

/**
 * After a capture: pre-adds the appointment's paid webinar or class seats to its
 * open calls, then fences the grants so a seat that ended meanwhile is taken back.
 */
export async function addPaidSeatsToOpenCalls(
  appointmentId: string,
): Promise<void> {
  // Without Stream no room is granted, so there is nothing to add or fence.
  if (!isStreamConfigured()) return;
  const seats = await prisma.appointmentParticipant.findMany({
    where: {
      appointmentId,
      role: "LEARNER",
      ...paidParticipant(),
      appointment: { appointmentType: { in: ["WEBINAR", "CLASS"] } },
    },
    select: { userId: true },
  });
  const userIds = seats.map((seat) => seat.userId);
  if (userIds.length === 0) return;
  // Lazy: access-revocation reaches this module through the room drive.
  const { fenceSeatGrants } = await import("@/lib/stream/access-revocation");
  try {
    await addSeatHoldersToOpenCalls(appointmentId, userIds);
  } finally {
    await fenceSeatGrants(appointmentId, userIds);
  }
}
