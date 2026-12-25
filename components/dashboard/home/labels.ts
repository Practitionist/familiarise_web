import { calendarDaysUntil } from "@/lib/appointments/occurrences";
import { formatForViewer, type ViewerZone } from "@/lib/time/viewer-zone";

/** "Today", "Tomorrow, Wed 13 Jan" or "Thu 14 Jan", counted on the viewer's calendar. */
export function dayHeading(at: Date, viewer: ViewerZone, now: Date): string {
  const days = calendarDaysUntil(at, viewer.zone, now);
  const date = formatForViewer(at, viewer, "EEE d MMM");
  if (days === 0) return `Today, ${date}`;
  if (days === 1) return `Tomorrow, ${date}`;
  return date;
}

/** A viewer's date with "am" and "pm" in lower case; a zone label keeps its capitals. */
export function formatMoment(
  at: Date | string,
  viewer: ViewerZone,
  pattern: string,
): string {
  return formatForViewer(at, viewer, pattern).replace(/\b[AP]M\b/, (half) =>
    half.toLowerCase(),
  );
}

export function clockTime(at: Date, viewer: ViewerZone): string {
  return formatMoment(at, viewer, "h:mm a");
}

/** The large line of the next session: "Today, 4:00 pm". */
export function dayAndTime(at: Date, viewer: ViewerZone, now: Date): string {
  const days = calendarDaysUntil(at, viewer.zone, now);
  let day = formatForViewer(at, viewer, "EEE d MMM");
  if (days === 0) day = "Today";
  if (days === 1) day = "Tomorrow";
  return `${day}, ${clockTime(at, viewer)}`;
}
