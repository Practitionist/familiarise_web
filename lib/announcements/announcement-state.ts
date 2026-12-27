/**
 * What an announcement is doing right now, from its three stored fields: the
 * active flag and the two dates. The banner read, the admin list's filter and a
 * row's badge all use this file, so "Showing now" always means the banner is showing.
 * Client-safe: no Prisma client.
 */

import type { Prisma } from "@prisma/client";

import type { Tone } from "@/lib/ui/tone";

/** In tab order. */
export const ANNOUNCEMENT_STATES = [
  "live",
  "scheduled",
  "draft",
  "ended",
] as const;
export type AnnouncementState = (typeof ANNOUNCEMENT_STATES)[number];

export const ANNOUNCEMENT_STATE_BADGE: Record<
  AnnouncementState,
  { label: string; tone: Tone }
> = {
  live: { label: "Showing now", tone: "success" },
  scheduled: { label: "Planned", tone: "info" },
  draft: { label: "Not showing", tone: "neutral" },
  ended: { label: "Ended", tone: "neutral" },
};

export interface AnnouncementWindow {
  isActive: boolean;
  startDate: Date | string | null;
  endDate: Date | string | null;
}

type Instant = Date | string | null | undefined;

const timeOf = (value: Instant): number | null =>
  value === null || value === undefined ? null : new Date(value).getTime();

/**
 * Ended once the end time has passed, whatever the flag says; otherwise Draft
 * while inactive, Scheduled before the start time, and Live from the start
 * time to the end time, both included.
 */
export function announcementState(
  announcement: AnnouncementWindow,
  now: Date,
): AnnouncementState {
  const at = now.getTime();
  const start = timeOf(announcement.startDate);
  const end = timeOf(announcement.endDate);
  if (end !== null && end < at) return "ended";
  if (!announcement.isActive) return "draft";
  if (start !== null && start > at) return "scheduled";
  return "live";
}

/** Whether the end time is after the start time; true when either is unset. */
export function endsAfterStart(startDate: Instant, endDate: Instant): boolean {
  const start = timeOf(startDate);
  const end = timeOf(endDate);
  return start === null || end === null || end > start;
}

const notEnded = (now: Date): Prisma.AnnouncementWhereInput => ({
  OR: [{ endDate: null }, { endDate: { gte: now } }],
});

/** The rows `announcementState` puts in `state`; each row matches exactly one state. */
export function announcementStateWhere(
  state: AnnouncementState,
  now: Date,
): Prisma.AnnouncementWhereInput {
  switch (state) {
    case "live":
      return {
        isActive: true,
        OR: [
          { startDate: null, endDate: null },
          { startDate: { lte: now }, endDate: null },
          { startDate: null, endDate: { gte: now } },
          { startDate: { lte: now }, endDate: { gte: now } },
        ],
      };
    case "scheduled":
      return { isActive: true, startDate: { gt: now }, ...notEnded(now) };
    case "draft":
      return { isActive: false, ...notEnded(now) };
    case "ended":
      return { endDate: { lt: now } };
  }
}
