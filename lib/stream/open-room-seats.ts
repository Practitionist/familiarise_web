import type { Prisma } from "@prisma/client";

import { withExtraSessions } from "@/lib/booking/extra-sessions";
import { accountInStanding, paidParticipant } from "@/lib/booking/participants";
import { MAX_CALL_DURATION_MS } from "@/lib/meetings/duration-cap";
import type { RunFailureReporter } from "@/lib/observability/run-failures";
import prisma, { type Tx } from "@/lib/prisma";
import {
  endedSeatHolders,
  persistSeatRevocation,
} from "@/lib/stream/access-revocation";
import { chunk, STREAM_BATCH_LIMIT } from "@/lib/stream/batch";
import { STREAM_CALL_TYPE, toCallId } from "@/lib/stream/call-cid";
import { OPENABLE_EVENT_STATUSES } from "@/lib/stream/dm-eligibility-statuses";
import {
  getStreamVideoClient,
  isExpectedStreamError,
  isRateLimitError,
  StreamUnavailableError,
  withStreamCircuitBreaker,
} from "@/lib/stream-client";

/** Rooms read at Stream in one run, soonest first. */
const ROOMS_PER_RUN = 30;

/** An open room of a live webinar or class, its extra sessions' included, where some learner's seat is not a paid one in good standing. */
const roomWithEndedSeat = (now: Date) => {
  const live = { status: { in: [...OPENABLE_EVENT_STATUSES] } };
  return {
    endedAt: null,
    occurrence: {
      deletedAt: null,
      endsAt: { gt: new Date(now.getTime() - MAX_CALL_DURATION_MS) },
      appointment: withExtraSessions({
        deletedAt: null,
        OR: [{ webinar: live }, { class: live }],
        participants: {
          some: {
            role: "LEARNER",
            NOT: { ...paidParticipant(), user: accountInStanding() },
          },
        },
      }),
    },
  } satisfies Prisma.MeetingWhereInput;
};

/** Work for the chat job's idle probe. */
export async function hasRoomWithEndedSeat(
  db: Pick<Tx, "meeting">,
  now: Date,
): Promise<boolean> {
  const room = await db.meeting.findFirst({
    where: roomWithEndedSeat(now),
    select: { id: true },
  });
  return room !== null;
}

/** Those of `userIds` who are members of the call at Stream; nobody when Stream has no such call. */
async function membersAmong(
  streamCallId: string,
  userIds: string[],
  failures: RunFailureReporter,
): Promise<string[]> {
  const call = getStreamVideoClient().video.call(
    STREAM_CALL_TYPE,
    toCallId(streamCallId),
  );
  const found: string[] = [];
  for (const ids of chunk(userIds, STREAM_BATCH_LIMIT)) {
    try {
      const { members } = await withStreamCircuitBreaker(
        () =>
          call.queryMembers({
            filter_conditions: { user_id: { $in: ids } },
            limit: STREAM_BATCH_LIMIT,
          }),
        undefined,
        failures,
      );
      found.push(...members.map((m) => m.user_id));
    } catch (error) {
      if (isExpectedStreamError(error)) return found;
      throw error;
    }
  }
  return found;
}

/**
 * Owes the removal of each learner whose webinar or class seat has ended and who is still a member of one of its open
 * rooms; `drain-vendor-revocations` reads the join gate again and removes them. Only someone with an ended seat is
 * asked about, so a host, a co-host and our support stay. One room's failed read is reported and the others go on; a
 * rate limit or an outage ends the pass.
 */
export async function oweEndedSeatsInOpenRooms(opts: {
  now: Date;
  pastDeadline: () => boolean;
  failures: RunFailureReporter;
}): Promise<{ owed: number; failed: number }> {
  const rooms = await prisma.meeting.findMany({
    where: roomWithEndedSeat(opts.now),
    select: {
      streamCallId: true,
      occurrence: {
        select: {
          appointmentId: true,
          appointment: { select: { extraOfAppointmentId: true } },
        },
      },
    },
    orderBy: [{ occurrence: { endsAt: "asc" } }, { id: "asc" }],
    take: ROOMS_PER_RUN,
  });
  const ended = new Map<string, string[]>();
  const owed = new Map<string, Set<string>>();
  let failed = 0;
  for (const { streamCallId, occurrence } of rooms) {
    if (opts.pastDeadline()) break;
    // The seat is on the class or webinar, never on its extra session.
    const bookingId =
      occurrence.appointment.extraOfAppointmentId ?? occurrence.appointmentId;
    const holders = ended.get(bookingId) ?? (await endedSeatHolders(bookingId));
    ended.set(bookingId, holders);
    if (holders.length === 0) continue;
    let members: string[];
    try {
      members = await membersAmong(streamCallId, holders, opts.failures);
    } catch (error) {
      if (isRateLimitError(error) || error instanceof StreamUnavailableError) {
        throw error;
      }
      failed += 1;
      opts.failures.add("room-members", error, { entityId: bookingId });
      continue;
    }
    if (members.length === 0) continue;
    owed.set(bookingId, new Set([...(owed.get(bookingId) ?? []), ...members]));
  }
  for (const [bookingId, userIds] of owed) {
    await persistSeatRevocation(bookingId, [...userIds]);
  }
  const people = [...owed.values()].reduce((sum, ids) => sum + ids.size, 0);
  return { owed: people, failed };
}
