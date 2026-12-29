/** The time an extended session holds: a room's extra minutes live on its Meeting, so a reader of booked ends misses them. */
import type { Prisma } from "@prisma/client";

import {
  MEETING_EXTENSION_SECONDS,
  resolveRoomEndsAt,
} from "@/lib/meetings/duration-cap";

/** Select on a session: what {@link heldUntil} reads beside its booked end. */
export const EXTENSION_READ = {
  meeting: { select: { extendedSeconds: true } },
} satisfies Prisma.AppointmentOccurrenceSelect;

/** When a session stops holding its time: its booked end, or the end of its extended room. */
export const heldUntil = (session: {
  endsAt: Date;
  meeting?: { extendedSeconds: number } | null;
}): Date =>
  resolveRoomEndsAt(session.endsAt, session.meeting?.extendedSeconds ?? 0);

/** The sessions that hold any part of `window`, an extended one's extra minutes included. */
export function holdsTimeDuring(window: {
  startsAt: Date;
  endsAt: Date;
}): Prisma.AppointmentOccurrenceWhereInput {
  const extendedInto = new Date(
    window.startsAt.getTime() - MEETING_EXTENSION_SECONDS * 1000,
  );
  return {
    AND: [
      { startsAt: { lt: window.endsAt } },
      {
        OR: [
          { endsAt: { gt: window.startsAt } },
          {
            endsAt: { gt: extendedInto },
            meeting: { extendedSeconds: { gt: 0 } },
          },
        ],
      },
    ],
  };
}
