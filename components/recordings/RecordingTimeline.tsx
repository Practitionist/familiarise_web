"use client";

import Link from "next/link";
import { useId, useState, type ReactNode } from "react";
import { ChevronRight, Info, Play } from "lucide-react";

import { KindChip } from "@/components/dashboard/KindChip";
import { Panel, PanelLink } from "@/components/dashboard/Panel";
import { StatusBadge } from "@/components/dashboard/StatusBadge";
import { Button } from "@/components/ui/button";
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import {
  scheduleWeekDays,
  scheduleWeekOf,
  weekRangeLabel,
} from "@/lib/appointments/session-schedule";
import {
  LIBRARY_KINDS,
  type LibraryRecording,
  type LibraryRecordingPart,
  type LibraryRetention,
  type LibraryTimeline,
} from "@/lib/library/library-query";
import {
  catchUpExplainer,
  keptUntilText,
  removedPartBadge,
  retentionText,
  rowBadge,
  timelineSubline,
} from "@/lib/stream/recording-copy";
import { rowRetention } from "@/lib/stream/recording-timeline";
import { useZonedFormat } from "@/lib/time/zoned-format";
import { cn } from "@/utils/tailwind";

/**
 * One layout for a booking's recordings in the Library and on the booking's
 * Recordings page: a header that says when and how long once, then one row
 * per session of the viewer's own booking, with its parts behind a toggle.
 */

/** Tells past and current batches of one class apart at a glance. */
const PHASE = {
  not_started: { label: "Not started", tone: "info" },
  running: { label: "Running", tone: "success" },
  finished: { label: "Finished", tone: "neutral" },
} as const;

function useDates() {
  const format = useZonedFormat();
  return {
    day: (iso: string) => format(iso, "d MMM yyyy"),
    dateTime: (iso: string) => format(iso, "EEE d MMM yyyy, h:mm a"),
    localDay: (iso: string) => format(iso, "yyyy-MM-dd"),
  };
}

function PlayButton({
  label,
  srLabel,
  onPlay,
}: Readonly<{ label: ReactNode; srLabel: string; onPlay: () => void }>) {
  return (
    <Button
      type="button"
      variant="outline"
      onClick={onPlay}
      aria-label={srLabel}
      className="h-10 gap-2 whitespace-nowrap"
    >
      <Play className="h-4 w-4 shrink-0" aria-hidden />
      {label}
    </Button>
  );
}

export interface TimelineRowsProps {
  rows: LibraryRecording[];
  onPlay: (part: LibraryRecordingPart, row: LibraryRecording) => void;
  /** Extra controls in a row's action cell (the host's Manage). */
  manage?: (row: LibraryRecording) => ReactNode;
  /** The same for each part of a multi-part session. */
  managePart?: (part: LibraryRecordingPart, row: LibraryRecording) => ReactNode;
  /** A host's upload control, under its session. */
  upload?: (row: LibraryRecording) => ReactNode;
  /** Rows carry `slot-<n>` ids so a `?slot=` link can scroll to them. */
  anchorRows?: boolean;
}

function SessionItem({
  row,
  retention,
  onPlay,
  manage,
  managePart,
  upload,
  anchorRows,
}: Readonly<
  Omit<TimelineRowsProps, "rows"> & {
    row: LibraryRecording;
    retention: LibraryRetention | null;
  }
>) {
  const partsId = useId();
  const { day, dateTime } = useDates();
  const [open, setOpen] = useState(false);
  const total = row.parts.length + row.removedParts.length;
  const multi = total > 1;
  const first = row.parts[0];
  const playable = first && row.state !== "before_you_joined";
  const badge = rowBadge(row, day);
  const kept = rowRetention(row, retention, new Date());
  const name = row.slotNumber ? `Session ${row.slotNumber}` : row.title;
  const facts = [
    row.title === name ? null : row.title,
    dateTime(row.sessionAt),
    row.parts.length > 0 && row.state !== "upcoming"
      ? `${row.durationInMinutes} min`
      : null,
    multi
      ? row.removedParts.length > 0
        ? `${row.parts.length} of ${total} parts available`
        : `${total} parts`
      : null,
  ].filter(Boolean);
  const uploadControl = upload?.(row);

  return (
    <li
      id={
        anchorRows && row.slotOrdinal !== null
          ? `slot-${row.slotOrdinal}`
          : undefined
      }
      className="px-4 py-2.5 sm:px-5"
    >
      <div className="flex min-h-10 flex-wrap items-center gap-x-4 gap-y-1">
        <p className="w-24 shrink-0 text-sm font-medium text-foreground">
          {name}
        </p>
        <div className="min-w-0 flex-1 basis-44 break-words text-sm text-muted-foreground">
          {facts.join(" · ")}
          {playable && badge && (
            <span className="flex items-center gap-1 text-[13px]">
              {badge}
              {row.catchUp && (
                <Tooltip>
                  <TooltipTrigger asChild>
                    <button
                      type="button"
                      className="-my-2.5 inline-flex h-10 w-10 shrink-0 items-center justify-center rounded-full focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                      aria-label="Why a catch-up"
                    >
                      <Info className="h-4 w-4" aria-hidden />
                    </button>
                  </TooltipTrigger>
                  <TooltipContent className="max-w-xs text-xs">
                    {catchUpExplainer(row.catchUp.from)}
                  </TooltipContent>
                </Tooltip>
              )}
            </span>
          )}
          {kept && (
            <span className="block">
              <span
                className={cn(
                  "mt-1 inline-block rounded px-1.5 py-0.5 text-xs",
                  kept.warning
                    ? "bg-amber-500/10 text-amber-800 dark:text-amber-300"
                    : "bg-muted text-muted-foreground",
                )}
              >
                {keptUntilText(kept.label, day)}
              </span>
            </span>
          )}
        </div>
        {!playable && badge && (
          <p className="text-[13px] text-muted-foreground">{badge}</p>
        )}
        <div className="flex flex-wrap items-center gap-1">
          {multi && (
            <Button
              type="button"
              variant="ghost"
              className="h-10 text-muted-foreground"
              aria-expanded={open}
              aria-controls={partsId}
              aria-label={`${open ? "Hide" : "Show"} parts of ${row.title}`}
              onClick={() => setOpen(!open)}
            >
              {open ? "Hide parts" : "Show parts"}
            </Button>
          )}
          {playable && (
            <PlayButton
              label={
                multi && first.partLabel
                  ? `Play ${first.partLabel.split(" of ")[0]!.toLowerCase()}`
                  : "Play"
              }
              srLabel={
                multi && first.partLabel
                  ? `Play ${first.partLabel.toLowerCase()}, ${row.title}`
                  : `Play ${row.title}`
              }
              onPlay={() => onPlay(first, row)}
            />
          )}
          {manage?.(row)}
        </div>
      </div>
      {multi && (
        <ul id={partsId} hidden={!open} className="mt-2 sm:ml-28">
          {row.parts.map((part) => (
            <li
              key={part.id}
              className="flex flex-wrap items-center justify-between gap-2 border-t border-border py-1.5 text-sm"
            >
              <span>
                {part.partLabel ?? part.title}{" "}
                <span className="text-muted-foreground">
                  · {part.durationInMinutes} min
                </span>
              </span>
              <span className="flex items-center gap-1">
                <PlayButton
                  label="Play"
                  srLabel={`Play ${row.title}, ${part.partLabel ?? part.title}`}
                  onPlay={() => onPlay(part, row)}
                />
                {managePart?.(part, row)}
              </span>
            </li>
          ))}
          {row.removedParts.map((removed) => (
            <li
              key={`removed-${removed.partNo}`}
              className="border-t border-border py-2 text-[13px] text-muted-foreground"
            >
              {removedPartBadge(removed, day)}
            </li>
          ))}
        </ul>
      )}
      {uploadControl}
    </li>
  );
}

/** Rows under their schedule week, in the order the weeks are first met. */
function byWeek(
  rows: LibraryRecording[],
  firstDay: string,
  localDay: (iso: string) => string,
) {
  const weeks = new Map<number, LibraryRecording[]>();
  for (const row of rows) {
    const week = scheduleWeekOf(firstDay, localDay(row.sessionAt));
    weeks.set(week, [...(weeks.get(week) ?? []), row]);
  }
  return [...weeks].map(([week, sessions]) => {
    const days = scheduleWeekDays(firstDay, week);
    return {
      week,
      range: weekRangeLabel(days.firstDay, days.lastDay),
      sessions,
    };
  });
}

/** A booking's recordings: title, type and person, the sessions, then how long they are kept. */
export function RecordingTimelineCard({
  title,
  who,
  kind,
  timeline,
  bookingHref,
  moreHref,
  weekly = false,
  latestFirst = false,
  rows,
  ...item
}: Readonly<
  TimelineRowsProps & {
    title: string;
    /** The other person or the audience, from the viewer's side. */
    who: string | null;
    kind: string;
    timeline: LibraryTimeline;
    /** "Open booking" in the header; null where the page already links back. */
    bookingHref: string | null;
    /** Where "<n> more upcoming sessions" leads; defaults to the booking. */
    moreHref?: string;
    /** Sub-headings by schedule week, for a mentorship's or class's own sessions. */
    weekly?: boolean;
    latestFirst?: boolean;
  }
>) {
  const bodyId = useId();
  const { day, dateTime, localDay } = useDates();
  const [open, setOpen] = useState(true);
  const chip = LIBRARY_KINDS.find((k) => k === kind);
  const subline = [who, timelineSubline(kind, timeline, day, dateTime)]
    .filter(Boolean)
    .join(" · ");
  const ordered = latestFirst ? [...rows].reverse() : rows;
  const weeks =
    weekly && timeline.firstSessionAt
      ? byWeek(ordered, localDay(timeline.firstSessionAt), localDay)
      : [{ week: null, range: "", sessions: ordered }];
  const more = moreHref ?? bookingHref;

  return (
    <Panel>
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 px-4 py-3 sm:px-5">
        <div className="flex min-w-0 flex-1 basis-60 items-start gap-1">
          <button
            type="button"
            aria-expanded={open}
            aria-controls={bodyId}
            aria-label={`${open ? "Hide" : "Show"} the recordings of ${title}`}
            onClick={() => setOpen(!open)}
            className="-ml-2 inline-flex h-10 w-10 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            <ChevronRight
              className={cn(
                "h-4 w-4 transition-transform",
                open && "rotate-90",
              )}
              aria-hidden
            />
          </button>
          <div className="min-w-0 py-1">
            <div className="flex flex-wrap items-center gap-2">
              <h2 className="min-w-0 break-words font-semibold text-foreground">
                {title}
              </h2>
              {chip && <KindChip kind={chip} />}
              {timeline.phase && (
                <StatusBadge {...PHASE[timeline.phase]} withDot size="sm" />
              )}
            </div>
            {subline && (
              <p className="text-[13px] text-muted-foreground">{subline}</p>
            )}
          </div>
        </div>
        {bookingHref && <PanelLink href={bookingHref}>Open booking</PanelLink>}
      </div>
      <div
        id={bodyId}
        hidden={!open}
        className="divide-y divide-border border-t border-border"
      >
        <TooltipProvider delayDuration={150}>
          {weeks.map(({ week, range, sessions }) => (
            <div key={week ?? "all"}>
              {week !== null && (
                <h3 className="flex flex-wrap gap-x-2 border-b border-border bg-muted/50 px-4 py-1.5 text-[13px] font-normal sm:px-5">
                  <span className="font-medium text-foreground">
                    Week {week}
                  </span>
                  <span className="text-muted-foreground">{range}</span>
                </h3>
              )}
              <ul className="divide-y divide-border">
                {sessions.map((row) => (
                  <SessionItem
                    key={row.id}
                    {...item}
                    row={row}
                    retention={timeline.retention}
                  />
                ))}
              </ul>
            </div>
          ))}
        </TooltipProvider>
        {more && timeline.moreUpcoming > 0 && (
          <p className="px-4 sm:px-5">
            <Link
              href={more}
              className="inline-flex min-h-10 items-center rounded-sm text-[13px] text-muted-foreground underline-offset-4 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              {timeline.moreUpcoming} more upcoming session
              {timeline.moreUpcoming === 1 ? "" : "s"}
            </Link>
          </p>
        )}
        {timeline.retention && (
          <p className="px-4 py-2.5 text-[13px] text-muted-foreground sm:px-5">
            {retentionText(
              timeline.retention,
              day,
              timeline.viewerRole === "host",
            )}
          </p>
        )}
      </div>
    </Panel>
  );
}
