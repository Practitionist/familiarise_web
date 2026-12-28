"use client";

import { useState } from "react";
import { ScheduleType } from "@prisma/client";
import { Alert, AlertDescription, AlertTitle } from "components/ui/alert";
import { Label } from "components/ui/label";
import { RadioGroup, RadioGroupItem } from "components/ui/radio-group";
import { Calendar, CalendarDays, Globe } from "lucide-react";
import { SlotValidationFeedback } from "@/components/schedule/SlotValidationFeedback";
import type { CalendarMonth, SlotsType } from "@/utils/schedule/types";
import { DAYS_OF_WEEK, formatDayDisplay } from "@/utils/dateTimeUtils";
import { calendarMonthDayKeys, plainDate } from "@/utils/schedule/editor-slots";
import { AvailabilityGrid } from "./AvailabilityGrid";
import { CopyDayHours } from "./CopyDayHours";
import { sameTimeZone } from "@/utils/schedule/weekly-projection";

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
}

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

/**
 * Stands in for the schedule type that is not selected. Its rows stay in the
 * editor until the hours are saved, and a save stores the selected type only.
 */
function UnselectedScheduleNote({
  label,
  count,
  noun,
}: Readonly<{
  label: string;
  /** How many of `noun` are typed under this type. */
  count: number;
  noun: "slot" | "date";
}>) {
  return (
    <div
      aria-live="polite"
      className="rounded-lg border border-dashed border-muted-foreground/30 bg-muted/50 p-4 text-sm text-muted-foreground"
    >
      <p className="font-medium">{label} is not selected</p>
      <p className="mt-1">
        Only the selected schedule type is saved.
        {count > 0 &&
          ` The ${count} ${count === 1 ? `${noun} typed here is` : `${noun}s typed here are`} kept while you edit and discarded once your hours are saved.`}
      </p>
    </div>
  );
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
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2 text-sm text-muted-foreground">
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
      {listed.map((date) => (
        <AvailabilityGrid
          key={date}
          dayKey={date}
          label={printPlainDate(date, {
            weekday: "long",
            month: "long",
            day: "numeric",
          })}
          slots={customSlots[date]}
          {...handlers}
        />
      ))}
    </div>
  );
}

/**
 * The hours editor the Availability page and the onboarding wizard both mount:
 * the schedule-type choice, the weekly days or the custom-date calendar, and
 * the validation summary. Presentational only; `useAvailabilityEditor` holds
 * the rows and each page wires its own loading and saving around it.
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
}: Readonly<AvailabilityEditorProps>) {
  const monthDayKeys = calendarMonthDayKeys(calendarMonth);

  const renderCalendarDays = () => {
    const firstDayOfMonth = plainDate(monthDayKeys[0]).getUTCDay();
    const days = [];

    for (let i = 0; i < firstDayOfMonth; i++) {
      days.push(<div key={`empty-${i}`} className="p-2"></div>);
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
          className={`p-2 rounded-full ${dayClass}`}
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
    <>
      <RadioGroup
        aria-label="Schedule type"
        value={scheduleType}
        onValueChange={onScheduleTypeChange}
        className="flex flex-col md:flex-row md:space-x-8 space-y-4 md:space-y-0"
      >
        <div className="flex-1">
          <div className="flex items-center justify-between mb-4">
            <Label htmlFor="WEEKLY" className="font-medium flex items-center">
              <Calendar className="w-4 h-4 mr-1" />
              Weekly Recurring
              <span className="ml-2 text-xs text-muted-foreground">
                (Shows recurring slots)
              </span>
            </Label>
            <RadioGroupItem id="WEEKLY" value={ScheduleType.WEEKLY} />
          </div>
          {scheduleType === ScheduleType.WEEKLY ? (
            <div className="space-y-4">
              <ScheduleZoneNotice
                arm={ScheduleType.WEEKLY}
                timezone={timezone}
                profileTimezone={profileTimezone}
                browserTimezone={browserTimezone}
              />
              {DAYS_OF_WEEK.map((day) => {
                const dayKey = day.toLowerCase();
                const label = formatDayDisplay(day);
                return (
                  <div key={day} className="space-y-2">
                    <AvailabilityGrid
                      dayKey={dayKey}
                      label={label}
                      slots={weeklySlots[dayKey]}
                      onAddSlot={onAddSlot}
                      onUpdateSlot={onUpdateSlot}
                      onDeleteSlot={onDeleteSlot}
                    />
                    <CopyDayHours
                      dayKey={dayKey}
                      label={label}
                      weeklySlots={weeklySlots}
                      onCopyDay={onCopyDay}
                    />
                  </div>
                );
              })}
            </div>
          ) : (
            <UnselectedScheduleNote
              label="Weekly Recurring"
              count={Object.values(weeklySlots).reduce(
                (n, rows) => n + (rows?.length ?? 0),
                0,
              )}
              noun="slot"
            />
          )}
        </div>

        <div className="flex-1">
          <div className="flex items-center justify-between mb-4">
            <Label htmlFor="CUSTOM" className="font-medium flex items-center">
              <CalendarDays className="w-4 h-4 mr-1" />
              Custom Schedule
              <span className="ml-2 text-xs text-muted-foreground">
                (Shows specific date slots)
              </span>
            </Label>
            <RadioGroupItem id="CUSTOM" value={ScheduleType.CUSTOM} />
          </div>
          {scheduleType !== ScheduleType.CUSTOM ? (
            <UnselectedScheduleNote
              label="Custom Schedule"
              count={Object.keys(customSlots).length}
              noun="date"
            />
          ) : (
            <div className="space-y-4">
              <ScheduleZoneNotice
                arm={ScheduleType.CUSTOM}
                timezone={timezone}
                profileTimezone={profileTimezone}
                browserTimezone={browserTimezone}
              />
              <div className="calendar-container bg-card border p-4 rounded-lg">
                <div className="flex justify-between items-center mb-4">
                  <button
                    type="button"
                    className="text-foreground hover:bg-accent p-2 rounded-full"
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
                    className="text-foreground hover:bg-accent p-2 rounded-full"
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

              <CustomDateList
                customSlots={customSlots}
                calendarMonth={calendarMonth}
                onAddSlot={onAddSlot}
                onUpdateSlot={onUpdateSlot}
                onDeleteSlot={onDeleteSlot}
              />
            </div>
          )}
        </div>
      </RadioGroup>

      <SlotValidationFeedback
        slots={scheduleType === ScheduleType.WEEKLY ? weeklySlots : customSlots}
        className="mt-4"
      />
    </>
  );
}
