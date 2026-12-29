import type { Announcement } from "@prisma/client";

/** What an audit row keeps of an announcement: its public title, whether it is on and when it runs. */
export function announcementLogOf(
  row: Pick<Announcement, "title" | "isActive" | "startDate" | "endDate">,
) {
  return {
    title: row.title,
    isActive: row.isActive,
    startDate: row.startDate?.toISOString() ?? null,
    endDate: row.endDate?.toISOString() ?? null,
  };
}
