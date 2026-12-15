import { createHash } from "node:crypto";
import type { DayOfWeek, ScheduleType } from "@prisma/client";
import type { Tx } from "@/lib/prisma";

/** The weekly columns every reader projects from, the zone included. */
export const DIGEST_WEEKLY_SELECT = {
  timezone: true,
  localStartDay: true,
  localStartMinutes: true,
  localEndDay: true,
  localEndMinutes: true,
} as const;

export interface AvailabilityDigestInput {
  scheduleType: ScheduleType;
  /** The profile zone a weekly save defaults to. */
  profileZone: string | null;
  weeklyRows: readonly {
    timezone: string | null;
    localStartDay: DayOfWeek | null;
    localStartMinutes: number | null;
    localEndDay: DayOfWeek | null;
    localEndMinutes: number | null;
  }[];
  customRows: readonly { startsAt: Date; endsAt: Date }[];
}

/** Orders by UTF-16 code unit, so the digest is the same in every locale. */
function byCodeUnit(a: string, b: string): number {
  if (a < b) return -1;
  return a > b ? 1 : 0;
}

/**
 * Names the schedule a settings save replaces: both row tables, the schedule
 * type and the profile zone. Row order and ids do not count; any other change does.
 */
export function availabilityDigest(input: AvailabilityDigestInput): string {
  const weekly = input.weeklyRows
    .map((row) =>
      [
        row.timezone,
        row.localStartDay,
        row.localStartMinutes,
        row.localEndDay,
        row.localEndMinutes,
      ].join(" "),
    )
    .sort(byCodeUnit);
  const custom = input.customRows
    .map((row) => `${row.startsAt.toISOString()}/${row.endsAt.toISOString()}`)
    .sort(byCodeUnit);
  return createHash("sha256")
    .update(
      JSON.stringify([input.scheduleType, input.profileZone, weekly, custom]),
    )
    .digest("hex");
}

/** The digest of the schedule as `db` reads it now; null for a missing profile. */
export async function readAvailabilityDigest(
  db: Pick<Tx, "expertProfile">,
  consultantProfileId: string,
): Promise<string | null> {
  // join-loading: allow shared helper whose client can be a transaction
  const profile = await db.expertProfile.findUnique({
    where: { id: consultantProfileId },
    select: {
      scheduleType: true,
      user: { select: { timezone: true } },
      availabilityWindowsWeekly: { select: DIGEST_WEEKLY_SELECT },
      availabilityWindowsCustom: { select: { startsAt: true, endsAt: true } },
    },
  });
  if (!profile) return null;
  return availabilityDigest({
    scheduleType: profile.scheduleType,
    profileZone: profile.user?.timezone ?? null,
    weeklyRows: profile.availabilityWindowsWeekly,
    customRows: profile.availabilityWindowsCustom,
  });
}
