"use client";

import { AnnouncementBanner } from "@/components/AnnouncementBar";
import { ListRow } from "@/components/dashboard/backoffice/record-parts";
import { StatusBadge } from "@/components/dashboard/StatusBadge";
import { Button } from "@/components/ui/button";
import {
  ANNOUNCEMENT_STATE_BADGE,
  type AnnouncementState,
} from "@/lib/announcements/announcement-state";
import type { Announcement } from "@/lib/backoffice/people-list-schemas";
import { OperatorTime } from "@/lib/time/operator-time";

/** When the banner shows: its start and end in India time, or that it has neither. */
function ShowingWindow({
  announcement,
}: Readonly<{ announcement: Announcement }>) {
  const { startDate, endDate } = announcement;
  if (!startDate && !endDate) return <>no start or end time</>;
  return (
    <>
      {startDate && (
        <>
          from <OperatorTime value={startDate} />
        </>
      )}
      {startDate && endDate && " "}
      {endDate && (
        <>
          until <OperatorTime value={endDate} />
        </>
      )}
    </>
  );
}

/** One announcement: its state, the banner as visitors see it, and its actions. */
export function AnnouncementRow({
  announcement,
  state,
  onEdit,
  onToggle,
  onDelete,
}: Readonly<{
  announcement: Announcement;
  state: AnnouncementState;
  onEdit: () => void;
  onToggle: () => void;
  onDelete: () => void;
}>) {
  return (
    <ListRow
      roomy
      title={announcement.title}
      detail={
        <div className="space-y-2">
          <p>
            Made <OperatorTime value={announcement.createdAt} kind="date" />,{" "}
            <ShowingWindow announcement={announcement} />
          </p>
          <AnnouncementBanner
            announcement={announcement}
            className="max-w-2xl rounded-lg"
          />
        </div>
      }
      meta={<StatusBadge {...ANNOUNCEMENT_STATE_BADGE[state]} />}
      actions={
        <>
          <Button variant="outline" onClick={onEdit}>
            Change
          </Button>
          {/* An ended banner shows again only once its dates are edited. */}
          {state !== "ended" && (
            <Button variant="outline" onClick={onToggle}>
              {announcement.isActive ? "Take it down" : "Put it up"}
            </Button>
          )}
          <Button variant="ghost" onClick={onDelete}>
            Delete
          </Button>
        </>
      }
    />
  );
}
