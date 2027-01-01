"use client";

import { useEffect, useMemo, useState } from "react";
import { Loader2, Plus, X } from "lucide-react";
import { fromZonedTime } from "date-fns-tz";

import { ConfirmDialog } from "@/components/dashboard/ConfirmDialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { useToast } from "@/hooks/use-toast";
import { useNowTick } from "@/hooks/use-now-tick";
import { createSubmissionKeys } from "@/lib/api/submission-key";
import { OUTCOME_UNKNOWN_MESSAGE } from "@/lib/fetch-helpers";
import {
  patternCollisionCopy,
  patternProblem,
  patternProblemCopy,
  projectPattern,
  sessionAtoms,
  startDatePhase,
  type PatternRow,
} from "@/lib/booking/class-pattern";
import {
  openWeeklyTimes,
  rowsFromOpenTimes,
} from "@/lib/booking/class-pattern-open-hours";
import { eventLeadMs } from "@/lib/booking/event-time-rules";
import {
  atomIndex,
  singleSessionOptions,
  SINGLE_SESSION_STATE_LABEL,
} from "@/lib/scheduling/single-session-options";
import { useAvailabilityWindow } from "@/lib/scheduling/use-availability-window";
import { formatDateTimeLabel } from "@/lib/time/display";
import { MAX_CLASS_SESSIONS_PER_DAY } from "@/utils/scheduling-engine/sessionCaps";
import { formatInViewerZone } from "@/lib/time/viewer-zone";
import { z } from "zod";
import { cn } from "@/utils/tailwind";

/** A refusal's text fields; any other shape falls back to the generic copy. */
const SaveRefusalSchema = z.object({
  error: z.string().optional(),
  message: z.string().optional(),
});

const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const PREVIEW_DAYS = 28;
const HALF_HOUR_MS = 30 * 60_000;

function timeLabel(minutes: number): string {
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}`;
}

/** The 48 local starts of a day that land on the UTC atoms, `phase` minutes past :00/:30. */
function dayTimes(phase: number): number[] {
  return Array.from({ length: 48 }, (_, i) => phase + i * 30);
}

/** Sessions a week spread across the week at 18:00 (18:15 at +05:45): 3 → Mon, Wed, Fri. */
export function defaultRows(
  sessionsPerWeek: number,
  phase: number,
): PatternRow[] {
  const count = Math.min(7, Math.max(1, sessionsPerWeek));
  const gap = Math.max(1, Math.floor(7 / count));
  return Array.from({ length: count }, (_, i) => ({
    weekday: (1 + i * gap) % 7,
    startMinutes: 18 * 60 + phase,
  }));
}

export interface ClassPatternSchedulerProps {
  classId: string;
  expertId: string;
  /** The host's zone: the pattern is wall-clock time there. */
  zone: string;
  sessionMinutes: number;
  totalSessions: number;
  sessionsPerWeek: number;
  /** The class already has sessions (re-planning an unsold class). */
  hasSessions: boolean;
  /**
   * "schedule" places an unsold class through the allocator; "retime" moves a
   * sold class's sessions that are 24 hours or more away through the series
   * re-time (`appointmentId` required), with its free-leave refund.
   */
  mode?: "schedule" | "retime";
  appointmentId?: string;
  /** Someone else acts for the host, whose hours only the host may go outside. */
  ownHoursOnly?: boolean;
  onSaved: () => void;
  onUseCalendar?: () => void;
}

/**
 * Schedule a whole class from a weekly pattern: a start date plus weekday and
 * time rows, previewed as the N sessions it produces with each one labelled
 * against the host's calendar. Saving sends exactly those times to the
 * allocator, which re-checks every one (overlap, co-hosts, the per-day cap).
 * Works the same on a phone; the week grid stays available as a calendar view.
 */
export function ClassPatternScheduler({
  classId,
  expertId,
  zone,
  sessionMinutes,
  totalSessions,
  sessionsPerWeek,
  hasSessions,
  mode = "schedule",
  appointmentId,
  ownHoursOnly = false,
  onSaved,
  onUseCalendar,
}: Readonly<ClassPatternSchedulerProps>) {
  const { toast } = useToast();
  const now = useNowTick(60_000);
  const notBeforeMs =
    now.getTime() + eventLeadMs(mode === "retime" ? "retime" : "makeup");
  const [startDate, setStartDate] = useState(() =>
    formatInViewerZone(new Date(notBeforeMs), zone, "yyyy-MM-dd"),
  );
  const phase = startDatePhase(startDate, zone);
  const times = useMemo(() => dayTimes(phase), [phase]);
  const usualRows = useMemo(
    () => defaultRows(sessionsPerWeek, phase),
    [sessionsPerWeek, phase],
  );
  // The host's weekly open times, read once so the rows don't move under them.
  const [openTimes, setOpenTimes] = useState<PatternRow[]>([]);
  const suggestedRows = useMemo(
    () => rowsFromOpenTimes(openTimes, usualRows),
    [openTimes, usualRows],
  );
  // Null until the host changes a row; from then on the rows are theirs.
  const [ownRows, setOwnRows] = useState<PatternRow[] | null>(null);
  const rows = ownRows ?? suggestedRows;
  const setRows = (change: (all: PatternRow[]) => PatternRow[]) =>
    setOwnRows(change(rows));
  const [saving, setSaving] = useState(false);
  const [confirmOutside, setConfirmOutside] = useState(false);
  const [keyFor] = useState(createSubmissionKeys);

  const pattern = { startDate, rows, zone };
  const problem = patternProblem(
    pattern,
    MAX_CLASS_SESSIONS_PER_DAY,
    sessionMinutes,
  );
  const { starts, collisions } = useMemo(
    () =>
      problem
        ? { starts: [], collisions: [] }
        : projectPattern(
            { startDate, rows, zone },
            { count: totalSessions, sessionMinutes, notBeforeMs },
          ),
    [
      problem,
      startDate,
      rows,
      zone,
      totalSessions,
      sessionMinutes,
      notBeforeMs,
    ],
  );
  // A clock change that runs two rows together blocks Save until the host moves one.
  const collision = collisions.at(0);

  // From the first possible day, today at the earliest, and never from the rows: their suggestion is read here.
  const today = formatInViewerZone(new Date(notBeforeMs), zone, "yyyy-MM-dd");
  const firstDay = fromZonedTime(
    `${startDate > today ? startDate : today}T00:00:00`,
    zone,
  );
  // On the half-hour grid, which a :45 zone's midnight is not.
  const previewStart = new Date(
    Math.floor(firstDay.getTime() / HALF_HOUR_MS) * HALF_HOUR_MS,
  );
  const previewEnd = new Date(
    previewStart.getTime() + PREVIEW_DAYS * 86_400_000,
  );
  const availability = useAvailabilityWindow({
    expertId,
    startUtc: previewStart,
    endUtc: previewEnd,
    timezone: zone,
    // A new plan replaces the class's saved sessions, so their times stay open to it.
    event: {
      classId,
      moving: mode === "retime",
      replanning: mode === "schedule" && hasSessions,
    },
    enabled: starts.length > 0,
  });
  const atoms = useMemo(
    () => atomIndex(availability.data),
    [availability.data],
  );
  const unread = !availability.data;
  const readFromMs = previewStart.getTime();
  useEffect(() => {
    if (openTimes.length > 0 || atoms.size === 0) return;
    const free = singleSessionOptions({
      atoms,
      dayStartMs: readFromMs,
      dayEndMs: readFromMs + PREVIEW_DAYS * 86_400_000,
      sessionMinutes,
      notBeforeMs,
    }).filter((option) => option.state === "free");
    if (free.length > 0) {
      setOpenTimes(
        openWeeklyTimes(
          free.map((option) => option.startMs),
          zone,
        ),
      );
    }
  }, [openTimes, atoms, readFromMs, sessionMinutes, notBeforeMs, zone]);

  const labelled = starts.map((start) => {
    const unchecked = {
      start,
      label: "Checked when you save",
      checked: false,
      blocking: false,
      outside: false,
      outsideCoHost: false,
    };
    const endMs = start.getTime() + sessionMinutes * 60_000;
    if (unread || endMs > previewEnd.getTime()) return unchecked;
    const [option] = singleSessionOptions({
      atoms,
      dayStartMs: start.getTime(),
      dayEndMs: start.getTime() + 1,
      sessionMinutes,
      notBeforeMs,
    });
    if (!option) return unchecked;
    return {
      start,
      checked: true,
      label: SINGLE_SESSION_STATE_LABEL[option.state],
      blocking: !option.selectable,
      outside: option.state === "outside-hours",
      outsideCoHost: option.state === "outside-cohost-hours",
    };
  });
  const blockedCount = labelled.filter((row) => row.blocking).length;
  const coHostCount = labelled.filter((row) => row.outsideCoHost).length;
  const busyCount = blockedCount - coHostCount;
  const outsideCount = labelled.filter((row) => row.outside).length;
  const uncheckedCount = labelled.filter((row) => !row.checked).length;
  const fitCount =
    labelled.length - blockedCount - outsideCount - uncheckedCount;
  // Nothing read yet: the host's hours are unknown, so Save asks first.
  const asksFirst = outsideCount > 0 || unread;
  const short = !problem && starts.length < totalSessions;

  const save = async () => {
    setSaving(true);
    // The same times re-sent reuse their key, so a retry replays the first answer.
    const idempotencyKey = keyFor({ mode, starts });
    try {
      const response =
        mode === "retime" && appointmentId
          ? await fetch(`/api/appointments/${appointmentId}/retime-series`, {
              method: "POST",
              headers: {
                "Content-Type": "application/json",
                "Idempotency-Key": idempotencyKey,
              },
              body: JSON.stringify({
                starts: starts.map((start) => start.toISOString()),
              }),
            })
          : await fetch(`/api/bookings/classes/${classId}/allocate`, {
              method: "PATCH",
              headers: {
                "Content-Type": "application/json",
                "Idempotency-Key": idempotencyKey,
              },
              body: JSON.stringify({
                isAuto: false,
                slots: sessionAtoms(starts, sessionMinutes),
                // Waives the host's own published hours, never a co-host's.
                override: true,
                displayZone: zone,
                ...(hasSessions ? {} : { initialAllocation: true }),
              }),
            });
      if (!response.ok) {
        const refusal = SaveRefusalSchema.safeParse(
          await response.json().catch(() => null),
        );
        const body = refusal.success ? refusal.data : {};
        toast({
          title: "Couldn't save the schedule",
          description:
            body.error ?? body.message ?? "Check the times and try again.",
          variant: "destructive",
        });
        // The preview was read before whatever the server refused.
        void availability.refetch();
        return;
      }
      toast({
        title:
          mode === "retime"
            ? `${starts.length} sessions moved — learners have been told`
            : `${starts.length} sessions scheduled`,
      });
      onSaved();
    } catch {
      // The request never got an answer, so the outcome is unknown.
      toast({
        title: "Couldn't reach the server",
        description: OUTCOME_UNKNOWN_MESSAGE,
        variant: "destructive",
      });
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="flex flex-col gap-4">
      <div className="grid gap-4 md:grid-cols-[16rem_1fr]">
        <div className="space-y-1">
          <Label htmlFor="class-start-date">First possible day</Label>
          <Input
            id="class-start-date"
            type="date"
            value={startDate}
            min={formatInViewerZone(new Date(notBeforeMs), zone, "yyyy-MM-dd")}
            onChange={(event) => setStartDate(event.target.value)}
          />
          <p className="text-xs text-muted-foreground">Times are in {zone}.</p>
        </div>
        <div className="space-y-2">
          <Label>Meets every week on</Label>
          {rows.map((row, index) => (
            <div key={`${index}`} className="flex items-center gap-2">
              <select
                aria-label={`Day ${index + 1}`}
                className="rounded-md border border-input bg-background px-2 py-1.5 text-sm"
                value={row.weekday}
                onChange={(event) =>
                  setRows((all) =>
                    all.map((r, i) =>
                      i === index
                        ? { ...r, weekday: Number(event.target.value) }
                        : r,
                    ),
                  )
                }
              >
                {WEEKDAYS.map((day, value) => (
                  <option key={day} value={value}>
                    {day}
                  </option>
                ))}
              </select>
              <select
                aria-label={`Time ${index + 1}`}
                className="rounded-md border border-input bg-background px-2 py-1.5 text-sm"
                value={row.startMinutes}
                onChange={(event) =>
                  setRows((all) =>
                    all.map((r, i) =>
                      i === index
                        ? { ...r, startMinutes: Number(event.target.value) }
                        : r,
                    ),
                  )
                }
              >
                {times.map((minutes) => (
                  <option key={minutes} value={minutes}>
                    {timeLabel(minutes)}
                  </option>
                ))}
              </select>
              <Button
                type="button"
                variant="ghost"
                size="sm"
                aria-label={`Remove day ${index + 1}`}
                disabled={rows.length === 1}
                onClick={() =>
                  setRows((all) => all.filter((_, i) => i !== index))
                }
              >
                <X className="h-4 w-4" />
              </Button>
            </div>
          ))}
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() =>
              setRows((all) => [
                ...all,
                openTimes.find(
                  (open) => !all.some((row) => row.weekday === open.weekday),
                ) ?? { weekday: 1, startMinutes: 18 * 60 + phase },
              ])
            }
          >
            <Plus className="mr-1 h-4 w-4" /> Add a day
          </Button>
          {ownRows === null && openTimes.length > 0 && (
            <p className="text-xs text-muted-foreground">
              Suggested from {ownHoursOnly ? "the expert's" : "your"} open
              hours. Change any day or time.
            </p>
          )}
          {rows.length !== sessionsPerWeek && (
            <p className="text-xs text-muted-foreground">
              The plan says {sessionsPerWeek} a week; this pattern meets{" "}
              {rows.length} times a week, so the class runs{" "}
              {rows.length > sessionsPerWeek ? "faster" : "longer"}.
            </p>
          )}
        </div>
      </div>

      <div className="rounded-md border">
        <div className="flex flex-wrap items-center justify-between gap-x-3 border-b px-3 py-2 text-sm">
          <span className="font-medium">
            {problem
              ? patternProblemCopy(problem, pattern, sessionMinutes)
              : `${starts.length} of ${totalSessions} sessions`}
          </span>
          {starts.length > 0 && (
            <span className="text-xs text-muted-foreground">
              {[
                `${fitCount} fit`,
                `${outsideCount} outside ${ownHoursOnly ? "the expert's" : "your"} hours`,
                ...(coHostCount > 0
                  ? [`${coHostCount} outside a co-host's hours`]
                  : []),
                `${busyCount} clash`,
                `${uncheckedCount} not checked`,
              ].join(" · ")}
            </span>
          )}
          {busyCount > 0 && (
            <span className="text-xs text-destructive">
              {busyCount} clash with your calendar — change those days or times
            </span>
          )}
          {ownHoursOnly && outsideCount > 0 && (
            <span className="text-xs text-destructive">
              {outsideCount} outside the expert&apos;s hours — change those days
              or times
            </span>
          )}
          {coHostCount > 0 && (
            <span className="text-xs text-destructive">
              {coHostCount} outside a co-host&apos;s hours — change those days
              or times
            </span>
          )}
        </div>
        <ol className="max-h-72 divide-y overflow-y-auto text-sm">
          {labelled.map(({ start, label, blocking }, index) => (
            <li
              key={start.toISOString()}
              className={cn(
                "flex items-center justify-between px-3 py-1.5",
                blocking && "bg-destructive/5",
              )}
            >
              <span>
                <span className="mr-2 tabular-nums text-muted-foreground">
                  {index + 1}.
                </span>
                {formatDateTimeLabel(start, { zone })}
              </span>
              <span
                className={cn(
                  "text-xs",
                  blocking ? "text-destructive" : "text-muted-foreground",
                )}
              >
                {label}
              </span>
            </li>
          ))}
        </ol>
        {collision && (
          <p
            role="alert"
            className="border-t px-3 py-2 text-xs text-destructive"
          >
            {patternCollisionCopy(collision)}
          </p>
        )}
        {short && (
          <p className="border-t px-3 py-2 text-xs text-destructive">
            This pattern can&apos;t place all {totalSessions} sessions. Pick an
            earlier start or more days.
          </p>
        )}
      </div>

      <div className="sticky bottom-0 z-10 flex flex-col gap-2 border-t bg-background py-2">
        {!ownHoursOnly && outsideCount > 0 && (
          <p className="text-sm text-amber-700 dark:text-amber-400">
            {outsideCount} of {starts.length} sessions are outside your
            published hours. You can still schedule them.
          </p>
        )}
        <div className="flex flex-wrap items-center justify-end gap-2">
          {onUseCalendar && (
            <Button type="button" variant="ghost" onClick={onUseCalendar}>
              Use the calendar view instead
            </Button>
          )}
          <Button
            type="button"
            onClick={() => (asksFirst ? setConfirmOutside(true) : void save())}
            disabled={
              saving ||
              Boolean(problem) ||
              Boolean(collision) ||
              short ||
              blockedCount > 0 ||
              (ownHoursOnly && asksFirst)
            }
          >
            {saving ? (
              <>
                <Loader2 className="mr-2 h-4 w-4 animate-spin" /> Saving…
              </>
            ) : mode === "retime" ? (
              `Move ${starts.length} sessions`
            ) : (
              `Schedule ${starts.length} sessions`
            )}
          </Button>
        </div>
      </div>
      <ConfirmDialog
        open={confirmOutside}
        onOpenChange={setConfirmOutside}
        title={
          unread
            ? "Schedule without checking your hours?"
            : "Schedule outside your published hours?"
        }
        description={
          unread
            ? "Your calendar has not loaded, so these times are not checked against your published hours. A time that clashes with a booking is still refused."
            : `${outsideCount} of ${starts.length} sessions fall outside the hours you publish. Learners see the times you pick.`
        }
        confirmLabel={
          mode === "retime"
            ? `Move ${starts.length} sessions`
            : `Schedule ${starts.length} sessions`
        }
        onConfirm={save}
      />
    </div>
  );
}
