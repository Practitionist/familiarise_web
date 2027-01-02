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

/** How often the chat job runs; it only picks the page, so a run that comes late or twice loses nothing for good. */
const RUN_EVERY_MS = 90 * 60_000;

type RoomPassStop = "rate_limited" | "stream_unavailable";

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

/** Why the pass must stop here: Stream is turning requests away or is down. Null for a failure of this one room. */
function stopReason(error: unknown): RoomPassStop | null {
  if (isRateLimitError(error)) return "rate_limited";
  return error instanceof StreamUnavailableError ? "stream_unavailable" : null;
}

/** The open rooms this run reads: with more than one run's worth, each run takes the next page, so none waits for ever. */
async function roomsOfRun(now: Date, take: number) {
  const where = roomWithEndedSeat(now);
  const pages = Math.ceil((await prisma.meeting.count({ where })) / take);
  const run = Math.floor(now.getTime() / RUN_EVERY_MS);
  return prisma.meeting.findMany({
    where,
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
    skip: pages > 1 ? (run % pages) * take : 0,
    take,
  });
}

/**
 * Owes the removal of each learner whose webinar or class seat has ended and who is still a member of one of its open
 * rooms; `drain-vendor-revocations` reads the join gate again and removes them. Only someone with an ended seat is
 * asked about, so a host, a co-host and our support stay. One room's failure is reported and the others go on; a rate
 * limit or an outage ends the pass. Each room's removals are written before the next room is read.
 */
export async function oweEndedSeatsInOpenRooms(opts: {
  now: Date;
  pastDeadline: () => boolean;
  failures: RunFailureReporter;
  roomsPerRun?: number;
}): Promise<{ owed: number; failed: number; stopped: RoomPassStop | null }> {
  const rooms = await roomsOfRun(opts.now, opts.roomsPerRun ?? ROOMS_PER_RUN);
  const ended = new Map<string, string[]>();
  const owed = new Set<string>();
  let failed = 0;
  const result = (stopped: RoomPassStop | null = null) => ({
    owed: owed.size,
    failed,
    stopped,
  });
  for (const { streamCallId, occurrence } of rooms) {
    if (opts.pastDeadline()) break;
    // The seat is on the class or webinar, never on its extra session.
    const bookingId =
      occurrence.appointment.extraOfAppointmentId ?? occurrence.appointmentId;
    const holders = ended.get(bookingId) ?? (await endedSeatHolders(bookingId));
    ended.set(bookingId, holders);
    const asked = holders.filter((id) => !owed.has(`${bookingId}:${id}`));
    if (asked.length === 0) continue;
    let members: string[];
    try {
      members = await membersAmong(streamCallId, asked, opts.failures);
    } catch (error) {
      const stopped = stopReason(error);
      if (stopped) return result(stopped);
      failed += 1;
      opts.failures.add("room-members", error, { entityId: bookingId });
      continue;
    }
    if (members.length === 0) continue;
    // It reports its own failure, and answers null when nothing was written.
    if (await persistSeatRevocation(bookingId, members)) {
      for (const id of members) owed.add(`${bookingId}:${id}`);
    } else failed += 1;
  }
  return result();
}
