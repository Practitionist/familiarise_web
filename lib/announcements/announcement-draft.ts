/**
 * The announcement form's values, the bodies its two routes accept, and the
 * confirmation a change needs before it is sent. Pure and client-safe.
 */

import type { Announcement } from "@/lib/backoffice/people-list-schemas";
import {
  formatOperatorInstant,
  fromOperatorWallTime,
  toOperatorWallTime,
} from "@/lib/time/operator-zone";

import {
  announcementState,
  endsAfterStart,
  type AnnouncementWindow,
} from "./announcement-state";

export interface AnnouncementDraft {
  title: string;
  content: string;
  isActive: boolean;
  /** India wall times as a datetime-local input holds them; "" for none. */
  startWall: string;
  endWall: string;
  backgroundColor: string;
  textColor: string;
  linkUrl: string;
  linkText: string;
}

export const NEW_ANNOUNCEMENT_DRAFT: AnnouncementDraft = {
  title: "",
  content: "",
  isActive: true,
  startWall: "",
  endWall: "",
  backgroundColor: "#000000",
  textColor: "#FFFFFF",
  linkUrl: "",
  linkText: "",
};

export function draftOf(announcement: Announcement): AnnouncementDraft {
  return {
    title: announcement.title,
    content: announcement.content,
    isActive: announcement.isActive,
    startWall: toOperatorWallTime(announcement.startDate),
    endWall: toOperatorWallTime(announcement.endDate),
    backgroundColor:
      announcement.backgroundColor ?? NEW_ANNOUNCEMENT_DRAFT.backgroundColor,
    textColor: announcement.textColor ?? NEW_ANNOUNCEMENT_DRAFT.textColor,
    linkUrl: announcement.linkUrl ?? "",
    linkText: announcement.linkText ?? "",
  };
}

/** The draft's active flag and dates as instants. */
export function draftWindow(draft: AnnouncementDraft): AnnouncementWindow {
  return {
    isActive: draft.isActive,
    startDate: fromOperatorWallTime(draft.startWall),
    endDate: fromOperatorWallTime(draft.endWall),
  };
}

/** Why the draft cannot be saved as it stands; null when it can. */
export function draftProblem(draft: AnnouncementDraft): string | null {
  const { startDate, endDate } = draftWindow(draft);
  if (draft.startWall && !startDate) return "Enter a valid start time.";
  if (draft.endWall && !endDate) return "Enter a valid end time.";
  if (!endsAfterStart(startDate, endDate)) {
    return "The end time must be after the start time.";
  }
  return null;
}

const isoOrNull = (wall: string): string | null =>
  fromOperatorWallTime(wall)?.toISOString() ?? null;

const shared = (draft: AnnouncementDraft) => ({
  title: draft.title,
  content: draft.content,
  isActive: draft.isActive,
  backgroundColor: draft.backgroundColor,
  textColor: draft.textColor,
  linkUrl: draft.linkUrl.trim() || null,
  linkText: draft.linkText.trim() || null,
});

/** `POST /api/announcements`: a date that is not set is left out. */
export function createAnnouncementBody(
  draft: AnnouncementDraft,
  postToInbox: boolean,
) {
  const startDate = isoOrNull(draft.startWall);
  const endDate = isoOrNull(draft.endWall);
  return {
    ...shared(draft),
    ...(startDate ? { startDate } : {}),
    ...(endDate ? { endDate } : {}),
    postToInbox,
  };
}

/** `PATCH /api/announcements/[id]`: a date that is not set is sent as null, which clears it. */
export function updateAnnouncementBody(draft: AnnouncementDraft) {
  return {
    ...shared(draft),
    startDate: isoOrNull(draft.startWall),
    endDate: isoOrNull(draft.endWall),
  };
}

export interface ChangeConfirm {
  title: string;
  description: string;
  confirmLabel: string;
  tone: "default" | "destructive";
}

/**
 * The question to ask before a change is sent: one that takes a live banner
 * off the site, puts a banner on it, or schedules a newly activated one.
 * Null when the change shows or hides nothing; `before` is null for a new one.
 */
export function changeConfirm(
  before: AnnouncementWindow | null,
  after: AnnouncementWindow,
  now: Date,
): ChangeConfirm | null {
  const was = before ? announcementState(before, now) : null;
  const next = announcementState(after, now);
  if (was === "live" && next !== "live") {
    return {
      title: "Remove this banner for everyone now?",
      description: "It stops showing on the site as soon as you confirm.",
      confirmLabel: "Remove banner",
      tone: "destructive",
    };
  }
  if (was !== "live" && next === "live") {
    return {
      title: "Show this banner to everyone now?",
      description: "Every visitor sees it as soon as you confirm.",
      confirmLabel: "Show banner",
      tone: "default",
    };
  }
  const activated = after.isActive && !before?.isActive;
  if (activated && next === "scheduled" && after.startDate) {
    return {
      title: "Schedule this banner for everyone?",
      description: `Every visitor sees it from ${formatOperatorInstant(after.startDate)}.`,
      confirmLabel: "Schedule banner",
      tone: "default",
    };
  }
  return null;
}
