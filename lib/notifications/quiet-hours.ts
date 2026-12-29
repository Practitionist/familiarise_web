// When a scheduled notice may arrive: local daytime, outside the recipient's own quiet hours.

import { formatInTimeZone } from "date-fns-tz";
import type { PrismaLike } from "@/lib/prisma";
import { DEFAULT_NOTIFICATION_TIMEZONE } from "@/lib/novu/humanize";
import {
  QUIET_HOURS_DEFAULT_END,
  QUIET_HOURS_DEFAULT_START,
} from "@/schemas/user";

/** Reminders go out only inside these local hours [start, end). */
export const WAKING_HOURS = { start: 8, end: 21 } as const;
/** Whether `now` is inside the waking hours of `zone`. */
export function inWakingHours(now: Date, zone: string): boolean {
  const hour = Number(formatInTimeZone(now, zone, "H"));
  return hour >= WAKING_HOURS.start && hour < WAKING_HOURS.end;
}

/** "HH:MM" as minutes past midnight, or null when malformed. */
function wallMinutes(value: string | null): number | null {
  const match = value ? /^(\d{1,2}):(\d{2})$/.exec(value.trim()) : null;
  if (!match) return null;
  const hours = Number(match[1]);
  const minutes = Number(match[2]);
  return hours > 23 || minutes > 59 ? null : hours * 60 + minutes;
}

function minutesNowIn(zone: string | null, now: Date): number {
  let clock: string;
  try {
    clock = formatInTimeZone(
      now,
      zone?.trim() || DEFAULT_NOTIFICATION_TIMEZONE,
      "HH:mm",
    );
  } catch {
    clock = formatInTimeZone(now, DEFAULT_NOTIFICATION_TIMEZONE, "HH:mm");
  }
  return wallMinutes(clock) ?? 0;
}

/** Users inside their quiet hours now (an overnight window wraps midnight). */
export async function usersInQuietHours(
  db: Pick<PrismaLike, "notificationPreference">,
  userIds: string[],
  now: Date,
): Promise<Set<string>> {
  const prefs = await db.notificationPreference.findMany({
    where: { userId: { in: userIds }, quietHoursEnabled: true },
    select: {
      userId: true,
      quietHoursStart: true,
      quietHoursEnd: true,
      quietHoursTimezone: true,
    },
  });
  const quiet = new Set<string>();
  for (const pref of prefs) {
    const start = wallMinutes(
      pref.quietHoursStart ?? QUIET_HOURS_DEFAULT_START,
    );
    const end = wallMinutes(pref.quietHoursEnd ?? QUIET_HOURS_DEFAULT_END);
    if (start === null || end === null || start === end) continue;
    const current = minutesNowIn(pref.quietHoursTimezone, now);
    const inside =
      start < end
        ? current >= start && current < end
        : current >= start || current < end;
    if (inside) quiet.add(pref.userId);
  }
  return quiet;
}
