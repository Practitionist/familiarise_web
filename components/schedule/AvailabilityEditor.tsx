"use client";

import { useId, useRef, useState } from "react";
import { ScheduleType } from "@prisma/client";
import { Alert, AlertDescription, AlertTitle } from "components/ui/alert";
import { Switch } from "components/ui/switch";
import { CalendarDays, Globe } from "lucide-react";
import { Panel } from "@/components/dashboard/Panel";
import { Segmented } from "@/components/dashboard/Segmented";
import { SlotValidationFeedback } from "@/components/schedule/SlotValidationFeedback";
import type { CalendarMonth, SlotsType } from "@/utils/schedule/types";
import { DAYS_OF_WEEK, formatDayDisplay } from "@/utils/dateTimeUtils";
import { calendarMonthDayKeys, plainDate } from "@/utils/schedule/editor-slots";
import { AvailabilityGrid } from "./AvailabilityGrid";
import { CopyDayHours } from "./CopyDayHours";
import { WeekCalendar, useCalendarShown } from "./WeekCalendar";
import { sameTimeZone } from "@/utils/schedule/weekly-projection";
import { getSlotStatistics } from "@/utils/scheduling-engine/interval-validation";
import {
  dayName,
  nextDayKey,
  type AddRangeResult,
  type BookedTime,
} from "@/utils/schedule/week-calendar";
import { cn } from "@/utils/tailwind";

export interface AvailabilityEditorProps {
  scheduleType: ScheduleType;
  onScheduleTypeChange: (value: string) => void;
  weeklySlots: SlotsType;
  customSlots: SlotsType;
  /** Today's YYYY-MM-DD in the schedule's zone. */
  customTodayKey: string;
  /** The month the custom-date calendar shows. */
  calendarMonth: CalendarMonth;
  onPrevMonth: () => void;
  onNextMonth: () => void;
  onToggleCustomDate: (dateString: string, isSelected: boolean) => void;
  onAddSlot: (dayKey: string) => void;
  onUpdateSlot: (
    dayKey: string,
    index: number,
    field: "startTime" | "endTime",
    value: string,
  ) => void;
  onDeleteSlot: (dayKey: string, index: number) => void;
  /** Replaces each of `toDays`' weekly hours with a copy of `fromDay`'s. */
  onCopyDay: (fromDay: string, toDays: string[]) => void;
  /** The schedule's zone: weekly hours and custom dates are both shown and typed in it. */
  timezone: string;
  /** `User.timezone`, when set. */
  profileTimezone: string | null;
  /** The zone this browser reports. */
  browserTimezone: string | null;
  /** Closes a weekly day, or opens it with the hours it had. */
  onSetDayOpen: (dayKey: string, open: boolean) => void;
  /** The week calendar above the day rows; the sign-up wizard has none. */
  calendar?: {
    /** Confirmed sessions in the coming days; null when they could not be read. */
    bookings: readonly BookedTime[] | null;
    onAddRange: (day: string, from: number, to: number) => AddRangeResult;
  };
  /** Said under the hours when nothing is wrong, for a page with a next step. */
  readyText?: string;
}

const nextDateKey = (dateKey: string) =>
  new Date(plainDate(dateKey).getTime() + 86_400_000)
    .toISOString()
    .slice(0, 10);

/** A plain date printed as itself, in no zone. */
const printPlainDate = (dateKey: string, parts: Intl.DateTimeFormatOptions) =>
  plainDate(dateKey).toLocaleDateString("en-US", { ...parts, timeZone: "UTC" });

/**
 * Which zone the selected arm's times are in, and how that can differ from
 * what the expert expects: their account's zone, or this device's.
 */
function ScheduleZoneNotice({
  arm,
  timezone,
  profileTimezone,
  browserTimezone,
}: Readonly<{
  arm: ScheduleType;
  timezone: string;
  profileTimezone: string | null;
  browserTimezone: string | null;
}>) {
  const isWeekly = arm === ScheduleType.WEEKLY;
  const deviceIsElsewhere =
    browserTimezone !== null && !sameTimeZone(browserTimezone, timezone);
  const keptOutsideAccountZone =
    profileTimezone !== null && !sameTimeZone(profileTimezone, timezone);
  // Worth saying only when this device would suggest another zone.
  const isAccountZoneElsewhere =
    profileTimezone !== null && !keptOutsideAccountZone && deviceIsElsewhere;
  // A custom save removes the weekly rows whose zone this is; the dates then show in this one.
  const zoneAfterCustomSave = profileTimezone ?? browserTimezone;
  return (
    <div className="space-y-2">
      <p className="flex items-center text-sm text-muted-foreground">
        <Globe className="w-4 h-4 mr-1 shrink-0" aria-hidden="true" />
        {isWeekly
          ? `Times are in ${timezone} and follow daylight saving automatically.`
          : `Dates and times are in ${timezone}.`}
        {isAccountZoneElsewhere && " This is your account's time zone."}
      </p>
      {isWeekly && keptOutsideAccountZone && (
        <Alert>
          <AlertTitle>Weekly hours kept in {timezone}</AlertTitle>
          <AlertDescription>
            Your profile timezone is {profileTimezone}, but your weekly hours
            stay in {timezone}. Learners are offered them at those clock times
            in {timezone}.
          </AlertDescription>
        </Alert>
      )}
      {!isWeekly &&
        zoneAfterCustomSave !== null &&
        !sameTimeZone(zoneAfterCustomSave, timezone) && (
          <Alert>
            <AlertDescription>
              These dates are typed in {timezone}, the zone your weekly hours
              are kept in; once you save a custom schedule they will show in{" "}
              {zoneAfterCustomSave}, at the same moments.
            </AlertDescription>
          </Alert>
        )}
      {deviceIsElsewhere && (
        <Alert>
          <AlertDescription>
            You&apos;re viewing in {browserTimezone}; your schedule is in{" "}
            {timezone}.
          </AlertDescription>
        </Alert>
      )}
    </div>
  );
}

const SCHEDULE_TYPES = [
  { value: ScheduleType.WEEKLY, label: "Same hours every week" },
  { value: ScheduleType.CUSTOM, label: "Only on chosen dates" },
] as const;

/**
 * Only the selected type is saved. Hours typed under the other are kept while
 * the expert edits and discarded once the hours are saved, so say how many.
 * Empty when there is nothing to lose.
 */
function otherTypeNote(
  scheduleType: ScheduleType,
  weeklySlots: SlotsType,
  customSlots: SlotsType,
): string {
  const isWeekly = scheduleType === ScheduleType.WEEKLY;
  const count = isWeekly
    ? Object.keys(customSlots).length
    : Object.values(weeklySlots).reduce((n, rows) => n + rows.length, 0);
  if (count === 0) return "";
  const noun = isWeekly ? "date" : "time range";
  const typed = count === 1 ? `${noun} under` : `${noun}s under`;
  const other = SCHEDULE_TYPES[isWeekly ? 1 : 0].label;
  return `Only the chosen type is saved. The ${count} ${typed} "${other}" ${count === 1 ? "is" : "are"} kept while you edit and discarded once your hours are saved.`;
}

/**
 * The chosen dates' hours: the calendar's month by default, every date on
 * request. A date whose hours block the save is listed whatever the month.
 */
function CustomDateList({
  customSlots,
  calendarMonth,
  ...handlers
}: Readonly<
  Pick<
    AvailabilityEditorProps,
    | "customSlots"
    | "calendarMonth"
    | "onAddSlot"
    | "onUpdateSlot"
    | "onDeleteSlot"
  >
>) {
  const [showAll, setShowAll] = useState(false);
  const dates = Object.keys(customSlots).sort((a, b) => a.localeCompare(b));
  if (dates.length === 0) return null;
  const monthDays = calendarMonthDayKeys(calendarMonth);
  const inMonth = new Set(monthDays);
  const listed = dates.filter(
    (date) =>
      showAll ||
      inMonth.has(date) ||
      customSlots[date].some((slot) => !slot.isValid),
  );
  const month = printPlainDate(monthDays[0], { month: "long" });
  const total = `${dates.length} date${dates.length === 1 ? "" : "s"}`;
  return (
    <div className="min-w-0">
      <div className="flex flex-wrap items-center justify-between gap-2 px-4 text-sm text-muted-foreground sm:px-5">
        <p aria-live="polite">
          {listed.length === 0
            ? `No dates in ${month} ${calendarMonth.year}.`
            : `Showing ${listed.length} of ${total}.`}
        </p>
        {(showAll || listed.length < dates.length) && (
          <button
            type="button"
            className="min-h-11 font-medium text-foreground underline underline-offset-4"
            onClick={() => setShowAll((all) => !all)}
          >
            {showAll ? `Show ${month} only` : `Show all ${total}`}
          </button>
        )}
      </div>
      <div className="divide-y divide-border">
        {listed.map((date) => (
          <AvailabilityGrid
            key={date}
            dayKey={date}
            label={printPlainDate(date, {
              weekday: "long",
              month: "long",
              day: "numeric",
            })}
            nextDayLabel={printPlainDate(nextDateKey(date), {
              weekday: "long",
              month: "long",
              day: "numeric",
            })}
            slots={customSlots[date]}
            {...handlers}
          />
        ))}
      </div>
    </div>
  );
}

/**
 * The hours editor the Availability page and the onboarding wizard both mount:
 * the schedule-type choice, the weekly days (with the week calendar where the
 * page asks for it) or the custom-date calendar, and the validation summary.
 * Presentational only; `useAvailabilityEditor` holds the rows and each page
 * wires its own loading and saving around it.
 */
export function AvailabilityEditor({
  scheduleType,
  onScheduleTypeChange,
  weeklySlots,
  customSlots,
  customTodayKey,
  calendarMonth,
  onPrevMonth,
  onNextMonth,
  onToggleCustomDate,
  onAddSlot,
  onUpdateSlot,
  onDeleteSlot,
  onCopyDay,
  timezone,
  profileTimezone,
  browserTimezone,
  onSetDayOpen,
  calendar,
  readyText,
}: Readonly<AvailabilityEditorProps>) {
  const monthDayKeys = calendarMonthDayKeys(calendarMonth);
  const isWeekly = scheduleType === ScheduleType.WEEKLY;
  const calendarId = useId();
  const [calendarShown, setCalendarShown] = useCalendarShown();
  const root = useRef<HTMLDivElement>(null);
  const [selected, setSelected] = useState<{
    day: string;
    index: number;
  } | null>(null);
  const select = (day: string, index: number) => setSelected({ day, index });
  /** From a calendar block to its row. */
  const goToRow = (day: string, index: number) => {
    select(day, index);
    const input = root.current?.querySelector<HTMLInputElement>(
      `[data-slot="${day}-${index}"]`,
    );
    input?.scrollIntoView?.({ block: "center" });
    input?.focus({ preventScroll: true });
  };
  const hours = getSlotStatistics(weeklySlots).totalDurationHours;

  const renderCalendarDays = () => {
    const firstDayOfMonth = plainDate(monthDayKeys[0]).getUTCDay();
    const days = [];

    for (let i = 0; i < firstDayOfMonth; i++) {
      days.push(<div key={`empty-${i}`} />);
    }

    for (const [index, dateString] of monthDayKeys.entries()) {
      const i = index + 1;
      const isSelected = customSlots[dateString] !== undefined;
      // A day that is wholly over cannot be added; one already chosen can still be removed.
      const isOver = dateString < customTodayKey && !isSelected;
      const fullDate = printPlainDate(dateString, {
        weekday: "long",
        month: "long",
        day: "numeric",
        year: "numeric",
      });
      let dayClass = "hover:bg-muted-foreground/20";
      if (isSelected) {
        dayClass = "bg-primary text-primary-foreground hover:bg-primary/90";
      }
      if (isOver) dayClass = "text-muted-foreground/60 cursor-not-allowed";

      days.push(
        <button
          key={`day-${i}`}
          type="button"
          className={`min-h-10 rounded-full p-2 tabular-nums focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${dayClass}`}
          aria-label={isOver ? `${fullDate}, in the past` : fullDate}
          aria-pressed={isSelected}
          aria-disabled={isOver || undefined}
          onClick={() => {
            if (!isOver) onToggleCustomDate(dateString, isSelected);
          }}
        >
          {i}
        </button>,
      );
    }

    return days;
  };

  return (
    <div ref={root} className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <Segmented
          label="Schedule type"
          value={scheduleType}
          options={SCHEDULE_TYPES}
          onChange={(value) => {
            if (value !== scheduleType) onScheduleTypeChange(value);
          }}
          className="w-full sm:w-fit [&>button]:min-h-10 [&>button]:flex-auto [&>button]:shrink [&>button]:justify-center [&>button]:whitespace-normal [&>button]:px-2 [&>button]:text-[13px] sm:[&>button]:flex-none sm:[&>button]:px-3 sm:[&>button]:text-sm"
        />
        {isWeekly && (
          <div className="ml-auto flex items-center gap-3">
            <p className="text-sm tabular-nums text-muted-foreground">
              {hours} {hours === 1 ? "hour" : "hours"} a week
            </p>
            {calendar && (
              <button
                type="button"
                aria-label={calendarShown ? "Hide calendar" : "Show calendar"}
                title={calendarShown ? "Hide calendar" : "Show calendar"}
                aria-expanded={calendarShown}
                aria-controls={calendarShown ? calendarId : undefined}
                onClick={() => setCalendarShown(!calendarShown)}
                className={cn(
                  "grid h-10 w-10 place-items-center rounded-lg border focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2",
                  calendarShown
                    ? "border-foreground bg-foreground text-background"
                    : "border-border bg-card text-foreground hover:bg-muted",
                )}
              >
                <CalendarDays className="h-4 w-4" aria-hidden />
              </button>
            )}
          </div>
        )}
      </div>
      <p aria-live="polite" className="text-sm text-muted-foreground">
        {otherTypeNote(scheduleType, weeklySlots, customSlots)}
      </p>
      <ScheduleZoneNotice
        arm={scheduleType}
        timezone={timezone}
        profileTimezone={profileTimezone}
        browserTimezone={browserTimezone}
      />

      {isWeekly ? (
        <>
          {calendar && calendarShown && (
            <WeekCalendar
              id={calendarId}
              weeklySlots={weeklySlots}
              timezone={timezone}
              bookings={calendar.bookings}
              selected={selected}
              onSelect={goToRow}
              onAdded={select}
              onAddRange={calendar.onAddRange}
            />
          )}
          <Panel>
            <div className="divide-y divide-border">
              {DAYS_OF_WEEK.map((day) => {
                const dayKey = day.toLowerCase();
                const label = formatDayDisplay(day);
                const open = Boolean(weeklySlots[dayKey]?.length);
                const switchId = `${calendarId}-${dayKey}`;
                return (
                  <AvailabilityGrid
                    key={day}
                    dayKey={dayKey}
                    label={label}
                    nextDayLabel={dayName(nextDayKey(dayKey))}
                    emptyText="Closed"
                    heading={
                      <>
                        <Switch
                          id={switchId}
                          aria-label={`Open on ${label}`}
                          checked={open}
                          onCheckedChange={(next) => onSetDayOpen(dayKey, next)}
                        />
                        <label
                          htmlFor={switchId}
                          className="flex min-h-10 flex-1 cursor-pointer items-center"
                        >
                          {label}
                        </label>
                      </>
                    }
                    slots={weeklySlots[dayKey]}
                    selectedIndex={
                      calendar && calendarShown && selected?.day === dayKey
                        ? selected.index
                        : undefined
                    }
                    onFocusSlot={select}
                    onAddSlot={onAddSlot}
                    onUpdateSlot={onUpdateSlot}
                    onDeleteSlot={(key, index) => {
                      setSelected(null);
                      onDeleteSlot(key, index);
                    }}
                    actions={
                      <CopyDayHours
                        dayKey={dayKey}
                        label={label}
                        weeklySlots={weeklySlots}
                        onCopyDay={onCopyDay}
                      />
                    }
                  />
                );
              })}
            </div>
          </Panel>
        </>
      ) : (
        <Panel>
          <div className="grid gap-x-2 gap-y-4 py-4 lg:grid-cols-[360px_minmax(0,1fr)]">
            <div className="space-y-4 px-4 sm:px-5">
              <div className="calendar-container rounded-lg border bg-card p-3">
                <div className="mb-4 flex items-center justify-between">
                  <button
                    type="button"
                    className="h-10 w-10 rounded-full text-foreground hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                    onClick={onPrevMonth}
                    aria-label="Previous month"
                  >
                    &larr;
                  </button>
                  <span className="font-medium">
                    {plainDate(monthDayKeys[0]).toLocaleString("default", {
                      month: "long",
                      year: "numeric",
                      timeZone: "UTC",
                    })}
                  </span>
                  <button
                    type="button"
                    className="h-10 w-10 rounded-full text-foreground hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                    onClick={onNextMonth}
                    aria-label="Next month"
                  >
                    &rarr;
                  </button>
                </div>
                <div className="grid grid-cols-7 gap-1 text-center">
                  {["Su", "Mo", "Tu", "We", "Th", "Fr", "Sa"].map((day) => (
                    <div key={day} className="text-sm font-medium">
                      {day}
                    </div>
                  ))}
                  {renderCalendarDays()}
                </div>
              </div>

              {!Object.keys(customSlots).some(
                (dateString) => dateString >= customTodayKey,
              ) && (
                <p className="text-sm text-muted-foreground">
                  You have no upcoming dates. Add dates so learners can book
                  you.
                </p>
              )}
            </div>

            <CustomDateList
              customSlots={customSlots}
              calendarMonth={calendarMonth}
              onAddSlot={onAddSlot}
              onUpdateSlot={onUpdateSlot}
              onDeleteSlot={onDeleteSlot}
            />
          </div>
        </Panel>
      )}

      <SlotValidationFeedback
        slots={isWeekly ? weeklySlots : customSlots}
        readyText={readyText}
        // The hours a week above already say this for a sound weekly schedule.
        quietWhenValid={isWeekly && !readyText}
      />
    </div>
  );
}
