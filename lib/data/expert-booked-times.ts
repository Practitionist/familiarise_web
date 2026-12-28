import "server-only";

import prisma from "@/lib/prisma";
import { BOOKING_TITLE_SELECT, bookingTitleOf } from "@/lib/data/booking-title";
import { reportSentryError } from "@/lib/observability/report";
import type { BookedTime } from "@/utils/schedule/week-calendar";
import {
  buildExpertOccupancyWhere,
  OCCUPYING_OCCURRENCE_WHERE,
} from "@/utils/scheduling-engine/occupancyPolicy";

const WINDOW_MS = 7 * 86_400_000;
/** Far more half-hour sessions than a week on the calendar can show apart. */
const LIMIT = 100;

/**
 * The expert's confirmed sessions of the coming seven days, co-hosted ones
 * included, for the Availability calendar. Null when they could not be read:
 * the hours stay editable without them. The caller checks access.
 */
export async function readBookedTimes(
  expertProfileId: string,
  now: Date = new Date(),
): Promise<BookedTime[] | null> {
  try {
    const profile = await prisma.expertProfile.findUnique({
      where: { id: expertProfileId },
      select: { userId: true },
    });
    if (!profile) return [];
    const rows = await prisma.appointmentOccurrence.findMany({
      where: {
        ...OCCUPYING_OCCURRENCE_WHERE,
        isTentative: false,
        endsAt: { gt: now },
        startsAt: { lt: new Date(now.getTime() + WINDOW_MS) },
        appointment: {
          deletedAt: null,
          ...buildExpertOccupancyWhere(expertProfileId, profile.userId, now),
        },
      },
      orderBy: { startsAt: "asc" },
      take: LIMIT,
      select: {
        id: true,
        startsAt: true,
        endsAt: true,
        appointment: { select: BOOKING_TITLE_SELECT },
      },
      relationLoadStrategy: "join",
    });
    return rows.map((row) => ({
      id: row.id,
      title: bookingTitleOf(row.appointment),
      startsAt: row.startsAt.toISOString(),
      endsAt: row.endsAt.toISOString(),
    }));
  } catch (error) {
    reportSentryError(error, {
      subsystem: "experts",
      op: "AvailabilityPage.bookedTimes",
      extra: { expertProfileId },
    });
    return null;
  }
}
