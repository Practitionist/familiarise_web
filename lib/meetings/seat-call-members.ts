import prisma from "@/lib/prisma";
import { withExtraSessions } from "@/lib/booking/extra-sessions";
import { paidParticipant } from "@/lib/booking/participants";
import {
  getStreamVideoClient,
  isStreamConfigured,
  streamErrorCode,
  streamHttpStatus,
  withStreamCircuitBreaker,
} from "@/lib/stream-client";
import { CALL_MEMBER_ROLE, STREAM_CALL_TYPE } from "@/lib/stream/call-cid";
import { assertValidUpdateCallMembers } from "@/lib/stream/video-contracts";
import { reportSentryError } from "@/lib/observability/report";

/**
 * Adds confirmed webinar or class attendees to the Stream calls already provisioned for the
 * appointment and its extra sessions, so their join skips the membership write. Best effort and post-commit: a missing
 * call is fine because the join route adds any member the call lacks. The caller fences the grants.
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
    select: { streamCallId: true },
  });
  if (meetings.length === 0) return;

  const memberPayload = {
    update_members: userIds.map((user_id) => ({
      user_id,
      role: CALL_MEMBER_ROLE,
    })),
  };
  assertValidUpdateCallMembers(memberPayload);

  const results = await Promise.allSettled(
    meetings.map(({ streamCallId }) =>
      withStreamCircuitBreaker(() =>
        getStreamVideoClient()
          .video.call(STREAM_CALL_TYPE, streamCallId)
          .updateCallMembers(memberPayload),
      ),
    ),
  );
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
