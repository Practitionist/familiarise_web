"use client";

import { useEffect, useState, type ReactNode } from "react";
import { useRouter } from "next/navigation";
import { TimePicker } from "@/components/scheduling/TimePicker";
import { MobileSetTimes } from "@/components/scheduling/MobileSetTimes";
import { ClassPatternScheduler } from "@/components/scheduling/ClassPatternScheduler";
import {
  manageTimingsPolicy,
  type TimePickerSubject,
} from "@/components/scheduling/time-picker-policy";
import { useSetBreadcrumbLabel } from "@/components/dashboard/breadcrumb-override";
import type { ContextChip } from "@/components/scheduling/SchedulingContextBar";
import { cn } from "@/utils/tailwind";
import { useViewerZone } from "@/lib/time/use-viewer-zone";
import { Button } from "@/components/ui/button";
import {
  classProgress,
  classRunLine,
  classScheduledLine,
} from "@/lib/appointments/class-progress";
import { holdsItsDay } from "@/lib/booking/class-day-counts";
import { keptByReplan } from "@/lib/booking/kept-by-replan";

/**
 * One of the page's two views. Out of sight it keeps its size rather than its
 * display, so a grid that loads there can still measure itself and scroll.
 */
function TimingsView({
  shown,
  className,
  children,
}: Readonly<{ shown: boolean; className: string; children: ReactNode }>) {
  return (
    <div
      className={cn(
        "min-h-0 flex-1",
        className,
        !shown && "absolute inset-0 overflow-hidden",
      )}
      style={shown ? undefined : { visibility: "hidden" }}
    >
      {children}
    </div>
  );
}

const allScheduledLine = (sessions: number) =>
  sessions === 1
    ? "The one session is scheduled"
    : `All ${sessions} sessions are scheduled`;

/** What a save in the shown view does to the sessions a class already has. */
function savedSessionsLine({
  scheduled,
  kept,
  partly,
  calendarView,
}: Readonly<{
  scheduled: number;
  kept: number;
  partly: boolean;
  calendarView: boolean;
}>): string {
  if (partly && calendarView) {
    return "The scheduled sessions stay. Pick times for the ones still missing.";
  }
  const replaced = scheduled - kept;
  if (replaced === 0) {
    return "The sessions given or starting within 24 hours stay. A weekly pattern plans the rest.";
  }
  const how = calendarView ? "new times" : "a weekly pattern";
  const sessions = replaced === 1 ? "session" : "sessions";
  const line = `Saving ${how} replaces the ${replaced} ${sessions} ${kept > 0 ? "still to come" : "already scheduled"}.`;
  return partly
    ? `${line} Picking times yourself keeps them and adds the rest.`
    : line;
}

/**
 * The expert half of the manage-timings page. A class opens on its weekly
 * pattern scheduler (mobile-friendly, previews all N sessions); the week grid
 * stays one click away as the calendar view. A class with some sessions
 * scheduled opens on the grid, which keeps them and adds the missing ones. The grid owns its own submit
 * (`useEventSlotAllocation` POSTs and toasts), so this only decides where to
 * go afterwards.
 */
export function ManageTimingsClient({
  subject,
  backHref,
  title,
  contextChips,
  laterHref,
  actsForHost = false,
}: Readonly<{
  subject: TimePickerSubject;
  backHref: string;
  title: string;
  contextChips?: ContextChip[];
  /** Set when the class editor opened this page: where "Do this later" leads. */
  laterHref?: string;
  /** The owning organisation plans for the expert: their hours only, and no week grid, which reads the expert's own calendar. */
  actsForHost?: boolean;
}>) {
  const router = useRouter();
  const { zone: viewerZone } = useViewerZone();
  // Replaces the generic "timings" crumb with the offering's own name (#1064).
  useSetBreadcrumbLabel(title);
  const isClass = subject.eventType === "class" && Boolean(subject.eventId);
  const progress = isClass
    ? classProgress(subject.slots ?? [], subject.totalSessions ?? 0)
    : null;
  const partly =
    progress !== null && progress.scheduled > 0 && progress.toPlace > 0
      ? progress
      : null;
  const opensOnCalendar = partly !== null;
  // What a new plan leaves in place, as the allocator counts it.
  const [openedAt] = useState(() => new Date());
  const kept = isClass
    ? keptByReplan(
        (subject.slots ?? []).flatMap((slot) =>
          slot.endsAt ? [{ ...slot, endsAt: slot.endsAt }] : [],
        ),
        openedAt,
      )
    : [];
  const [calendarView, setCalendarView] = useState(!isClass || opensOnCalendar);
  const [calendarOpened, setCalendarOpened] = useState(calendarView);
  const [patternOpened, setPatternOpened] = useState(!calendarView);
  const show = (calendar: boolean) => {
    if (calendar) setCalendarOpened(true);
    else setPatternOpened(true);
    setCalendarView(calendar);
  };
  // Read once: a rotated phone must not swap the picker and lose its picks.
  const [narrow, setNarrow] = useState<boolean | null>(null);
  useEffect(() => {
    setNarrow(actsForHost || !window.matchMedia("(min-width: 1024px)").matches);
    if (opensOnCalendar) {
      setCalendarOpened(true);
      setCalendarView(true);
    }
  }, [opensOnCalendar, actsForHost]);

  const goBack = () => {
    router.push(backHref);
    router.refresh();
  };

  const laterBar = laterHref ? (
    <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 rounded-lg border border-border bg-muted/40 p-3">
      <p className="text-sm text-muted-foreground">
        Your class is saved. Learners can enrol once every session has a time;
        until then its page says &quot;Dates to be announced&quot;.
      </p>
      <Button
        type="button"
        variant="outline"
        size="sm"
        onClick={() => router.push(laterHref)}
      >
        Do this later
      </Button>
    </div>
  ) : null;

  const policy = manageTimingsPolicy({ onSubmit: goBack });
  const planned = progress !== null && progress.scheduled > 0 ? progress : null;
  const scheduledRun = planned
    ? classRunLine(
        (subject.slots ?? []).filter(holdsItsDay).map((slot) => slot.startsAt),
        subject.schedulingTimezone ?? viewerZone,
      )
    : null;
  const plannedLine = planned && (
    <div className="shrink-0 rounded-lg border border-border bg-muted px-3 py-2 text-sm">
      <p className="font-medium text-foreground">
        {partly
          ? classScheduledLine(partly.scheduled, partly.total)
          : allScheduledLine(planned.scheduled)}
      </p>
      {!partly && scheduledRun && (
        <p className="text-muted-foreground">{scheduledRun}</p>
      )}
      <p className="text-muted-foreground">
        {savedSessionsLine({
          scheduled: planned.scheduled,
          kept: kept.length,
          partly: partly !== null,
          // The phone's picker only adds missing sessions, so a full class is planned again by pattern.
          calendarView: calendarView && (partly !== null || !narrow),
        })}
      </p>
    </div>
  );

  // A view stays mounted once opened, hidden while the other shows, so a
  // switch keeps its picks, its week and its rows.
  return (
    <div className="flex min-h-0 flex-1 flex-col gap-2">
      {laterBar}
      {plannedLine}
      <div className="relative flex min-h-0 flex-1 flex-col">
        {isClass && patternOpened && subject.eventId && (
          // The page is a fixed-height viewport fill, so the scheduler scrolls inside it.
          <TimingsView shown={!calendarView} className="overflow-y-auto">
            <ClassPatternScheduler
              classId={subject.eventId}
              expertId={subject.expertProfileId}
              zone={subject.schedulingTimezone ?? viewerZone}
              sessionMinutes={Math.round(
                (subject.sessionDurationInHours ?? 1) * 60,
              )}
              totalSessions={
                subject.totalSessions ?? subject.sessionsPerWeek ?? 1
              }
              sessionsPerWeek={subject.sessionsPerWeek ?? 1}
              hasSessions={(subject.slots?.length ?? 0) > 0}
              keptStarts={kept.map((session) => session.startsAt)}
              period={{ start: subject.allowedStart, end: subject.allowedEnd }}
              ownHoursOnly={actsForHost}
              onSaved={goBack}
              onUseCalendar={() => show(true)}
            />
          </TimingsView>
        )}
        {calendarOpened && (
          <TimingsView shown={calendarView} className="flex flex-col gap-2">
            {isClass && (
              <div className="flex justify-end">
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  onClick={() => show(false)}
                >
                  {partly
                    ? "Plan the whole class again"
                    : "Schedule from a weekly pattern instead"}
                </Button>
              </div>
            )}
            {narrow && subject.eventId && (
              <MobileSetTimes
                subject={subject}
                eventId={subject.eventId}
                zone={viewerZone}
                onDone={goBack}
              />
            )}
            {narrow === false && (
              <TimePicker
                className="min-h-0 flex-1"
                policy={policy}
                subject={subject}
                onCancel={goBack}
                contextChips={contextChips}
              />
            )}
          </TimingsView>
        )}
      </div>
    </div>
  );
}
