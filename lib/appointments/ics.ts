// "Add to calendar" for a booking, built in the browser and by the signed .ics route. Times are
// UTC (`Z`), which every calendar converts to the reader's zone; `zone` rides as `X-WR-TIMEZONE`.

export interface IcsSession {
  /** The entry's identity: a file that repeats it updates the entry instead of adding one. */
  id: string;
  startsAt: Date;
  endsAt: Date | null;
  /** Rises with each change, so a calendar takes the newer file. */
  sequence?: number;
  /** The entry is withdrawn. */
  cancelled?: boolean;
}

/** One occurrence row of a booking, dead ones included. */
export interface CalendarRow {
  id: string;
  ordinal: number;
  startsAt: Date;
  endsAt: Date | null;
  updatedAt: Date;
  isTentative: boolean;
  completionStatus: string | null;
  deletedAt: Date | null;
}

const isCurrent = (row: CalendarRow) =>
  !row.deletedAt &&
  row.completionStatus !== "CANCELLED" &&
  row.completionStatus !== "RESCHEDULED";

/**
 * A booking's calendar entries, one per session ahead. A move can write a new row under the same ordinal, so an entry
 * is named by the first row of its ordinal. A cancelled session, and every session once the seat ended, is withdrawn.
 */
export function calendarEntries(
  rows: readonly CalendarRow[],
  { seatEndedAt, now }: { seatEndedAt: Date | null; now: Date },
): IcsSession[] {
  const byOrdinal = new Map<number, CalendarRow[]>();
  for (const row of rows) {
    byOrdinal.set(row.ordinal, [...(byOrdinal.get(row.ordinal) ?? []), row]);
  }
  return [...byOrdinal.values()]
    .flatMap((same) => {
      const newestFirst = [...same].sort(
        (a, b) => b.updatedAt.getTime() - a.updatedAt.getTime(),
      );
      const current = same.find(isCurrent);
      const waiting = same.some(
        (row) => !row.deletedAt && row.completionStatus === "RESCHEDULED",
      );
      const shown = current ?? (waiting ? undefined : newestFirst[0]);
      if (!shown || shown.startsAt <= now) return [];
      if (
        current &&
        (current.isTentative || current.completionStatus !== "SCHEDULED")
      )
        return [];
      // Row ids are time-ordered, so the smallest is the first row.
      const [first] = same
        .map((row) => row.id)
        .sort((a, b) => (a < b ? -1 : 1));
      const changedAt = Math.max(
        newestFirst[0].updatedAt.getTime(),
        seatEndedAt?.getTime() ?? 0,
      );
      return [
        {
          id: first,
          startsAt: shown.startsAt,
          endsAt: shown.endsAt,
          sequence: Math.floor(changedAt / 1000),
          cancelled: !current || seatEndedAt !== null,
        },
      ];
    })
    .sort((a, b) => a.startsAt.getTime() - b.startsAt.getTime());
}

export interface IcsInput {
  title: string;
  description?: string;
  /** Absolute URL of the booking, so the event links back to it. */
  url?: string;
  sessions: IcsSession[];
  /** IANA zone of the viewer, e.g. "Asia/Kolkata". */
  zone: string;
  now?: Date;
}

/** A session without an end is booked for this long. */
const DEFAULT_LENGTH_MS = 60 * 60 * 1000;

/** The session's end, or its start plus the default length when it has none. */
export function sessionEnd(startsAt: Date, endsAt: Date | null): Date {
  return endsAt ?? new Date(startsAt.getTime() + DEFAULT_LENGTH_MS);
}

/** A UTC date-time in the basic format calendars read, e.g. `20261107T093000Z`. */
export function stamp(date: Date): string {
  return date
    .toISOString()
    .replaceAll(/[-:]/g, "")
    .replace(/\.\d{3}/, "");
}

/** RFC 5545 §3.3.11 text escaping. */
function escapeText(value: string): string {
  return value
    .replaceAll("\\", "\\\\")
    .replaceAll(";", String.raw`\;`)
    .replaceAll(",", String.raw`\,`)
    .replaceAll(/\r?\n/g, String.raw`\n`);
}

const MAX_LINE_OCTETS = 75;

/** UTF-8 octets of one code point; computed so the browser and the server agree without an encoder. */
function utf8Octets(char: string): number {
  const code = char.codePointAt(0) ?? 0;
  if (code < 0x80) return 1;
  if (code < 0x800) return 2;
  return code < 0x10000 ? 3 : 4;
}

/** RFC 5545 §3.1: split a content line over 75 octets with CRLF + space, never inside a character. */
function foldLine(line: string): string {
  const parts: string[] = [];
  let current = "";
  let octets = 0;
  for (const char of line) {
    const size = utf8Octets(char);
    // A continuation line spends one octet on its leading space.
    const limit = parts.length === 0 ? MAX_LINE_OCTETS : MAX_LINE_OCTETS - 1;
    if (octets + size > limit) {
      parts.push(current);
      current = "";
      octets = 0;
    }
    current += char;
    octets += size;
  }
  parts.push(current);
  return parts.join("\r\n ");
}

export function buildIcs({
  title,
  description,
  url,
  sessions,
  zone,
  now = new Date(),
}: IcsInput): string {
  const withdrawsAll =
    sessions.length > 0 && sessions.every((session) => session.cancelled);
  const lines = [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    "PRODID:-//Familiarise//Appointments//EN",
    "CALSCALE:GREGORIAN",
    `METHOD:${withdrawsAll ? "CANCEL" : "PUBLISH"}`,
    `X-WR-TIMEZONE:${zone}`,
  ];
  for (const session of sessions) {
    const end = sessionEnd(session.startsAt, session.endsAt);
    lines.push(
      "BEGIN:VEVENT",
      `UID:${session.id}@familiarise`,
      `DTSTAMP:${stamp(now)}`,
      `SEQUENCE:${session.sequence ?? 0}`,
      `STATUS:${session.cancelled ? "CANCELLED" : "CONFIRMED"}`,
      `DTSTART:${stamp(session.startsAt)}`,
      `DTEND:${stamp(end)}`,
      `SUMMARY:${escapeText(title)}`,
      ...(description ? [`DESCRIPTION:${escapeText(description)}`] : []),
      ...(url ? [`URL:${url}`] : []),
      "END:VEVENT",
    );
  }
  lines.push("END:VCALENDAR");
  // RFC 5545 lines end in CRLF.
  return `${lines.map(foldLine).join("\r\n")}\r\n`;
}
