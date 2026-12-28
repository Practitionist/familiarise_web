import {
  calendarDaysUntil,
  getProximityLabel,
} from "@/lib/appointments/occurrences";
import { timeRangeParts } from "@/lib/time/time-range";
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

/**
 * Both ends of a session. The end names its day when that is another one, and
 * both name their zone where a clock change makes the time unclear.
 */
export function sessionTimes(
  { startsAt, endsAt }: { startsAt: Date; endsAt: Date },
  viewer: ViewerZone,
): { from: string; to: string } {
  const parts = timeRangeParts(startsAt, endsAt, viewer.zone, {
    named: !viewer.own,
  });
  const lower = (text: string) =>
    text.replace(/\b[AP]M\b/, (half) => half.toLowerCase());
  return { from: lower(parts.from), to: lower(parts.to) };
}

export function untilLabel(
  session: { startsAt: Date; endsAt: Date },
  viewer: ViewerZone,
): string {
  return `until ${sessionTimes(session, viewer).to}`;
}

/** The large line of the next session: "Today, 4:00 pm". */
export function dayAndTime(at: Date, viewer: ViewerZone, now: Date): string {
  const days = calendarDaysUntil(at, viewer.zone, now);
  let day = formatForViewer(at, viewer, "EEE d MMM");
  if (days === 0) day = "Today";
  if (days === 1) day = "Tomorrow";
  return `${day}, ${clockTime(at, viewer)}`;
}

/** How long until a session starts, in words. */
export function awayLabel(
  session: { startsAt: Date; endsAt: Date },
  zone: string,
  now: Date,
): string {
  const minutes = Math.ceil(
    (session.startsAt.getTime() - now.getTime()) / 60_000,
  );
  if (minutes <= 0) {
    return session.endsAt > now ? "in progress" : "room still open";
  }
  if (minutes < 60) return `in ${minutes} min`;
  const proximity =
    getProximityLabel(session.startsAt, zone, now) ?? "coming up";
  if (proximity !== "Today") return proximity.replace("Tomorrow", "tomorrow");
  const rest = minutes % 60;
  return `in ${Math.floor(minutes / 60)} h${rest ? ` ${rest} min` : ""}`;
}

/** Said in place of Join while the window of `joinWindowMs` is still shut. */
export function joinOpensNote(
  startsAt: Date,
  joinWindowMs: number,
  viewer: ViewerZone,
  now: Date,
): string {
  const opensAt = new Date(startsAt.getTime() - joinWindowMs);
  return calendarDaysUntil(opensAt, viewer.zone, now) === 0
    ? `Join opens at ${clockTime(opensAt, viewer)}`
    : `Join opens ${joinWindowMs / 60_000} minutes before`;
}
