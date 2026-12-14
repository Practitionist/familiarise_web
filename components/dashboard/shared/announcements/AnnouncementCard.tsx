"use client";

import { Pencil, Trash2 } from "lucide-react";

import { AnnouncementBanner } from "@/components/AnnouncementBar";
import { ConfirmDialog } from "@/components/dashboard/ConfirmDialog";
import { StatusBadge } from "@/components/dashboard/StatusBadge";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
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
  if (!startDate && !endDate) return <>No start or end time</>;
  return (
    <>
      {startDate && (
        <>
          Starts <OperatorTime value={startDate} />
        </>
      )}
      {startDate && endDate && ", "}
      {endDate && (
        <>
          {startDate ? "ends " : "Ends "}
          <OperatorTime value={endDate} />
        </>
      )}
    </>
  );
}

/** One announcement: its state, the banner as visitors see it, and its actions. */
export function AnnouncementCard({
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
  onDelete: () => Promise<void>;
}>) {
  return (
    <Card>
      <CardHeader className="pb-2">
        <div className="flex items-start justify-between gap-2">
          <div>
            <CardTitle className="text-lg">{announcement.title}</CardTitle>
            <CardDescription>
              Created{" "}
              <OperatorTime value={announcement.createdAt} kind="date" />
              <span className="block">
                <ShowingWindow announcement={announcement} />
              </span>
            </CardDescription>
          </div>
          <StatusBadge {...ANNOUNCEMENT_STATE_BADGE[state]} />
        </div>
      </CardHeader>
      <CardContent className="space-y-4">
        <AnnouncementBanner
          announcement={announcement}
          className="rounded-lg"
        />
        <div className="flex flex-wrap items-center gap-2">
          <Button variant="outline" size="sm" onClick={onEdit}>
            <Pencil className="mr-1 h-4 w-4" />
            Edit
          </Button>
          {/* An ended banner shows again only once its dates are edited. */}
          {state !== "ended" && (
            <Button variant="outline" size="sm" onClick={onToggle}>
              {announcement.isActive ? "Deactivate" : "Activate"}
            </Button>
          )}
          <ConfirmDialog
            trigger={
              <Button variant="destructive" size="sm">
                <Trash2 className="mr-1 h-4 w-4" />
                Delete
              </Button>
            }
            title="Delete this announcement?"
            description={`"${announcement.title}" disappears for every user. This cannot be undone.`}
            confirmLabel="Delete"
            tone="destructive"
            onConfirm={onDelete}
          />
        </div>
      </CardContent>
    </Card>
  );
}
