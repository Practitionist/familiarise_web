"use client";

import { ScheduleType } from "@prisma/client";
import { Alert, AlertDescription, AlertTitle } from "components/ui/alert";
import { Label } from "components/ui/label";
import { RadioGroup, RadioGroupItem } from "components/ui/radio-group";
import { Calendar, CalendarDays, Globe } from "lucide-react";
import { SlotValidationFeedback } from "@/components/schedule/SlotValidationFeedback";
import type { SlotsType } from "@/utils/schedule/types";
import {
  DAYS_OF_WEEK,
  formatDayDisplay,
  getDaysInMonth,
  getFirstDayOfMonth,
  getLocalDateString,
} from "@/utils/dateTimeUtils";
import { AvailabilityGrid } from "./AvailabilityGrid";
import { CopyDayHours } from "./CopyDayHours";
import { sameTimeZone } from "@/utils/schedule/weekly-projection";

export interface AvailabilityEditorProps {
  scheduleType: ScheduleType;
  onScheduleTypeChange: (value: string) => void;
  weeklySlots: SlotsType;
  customSlots: SlotsType;
  /** Today's YYYY-MM-DD in the zone custom dates are edited in. */
  customTodayKey: string;
  currentDate: Date;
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
  /** The zone the weekly hours are kept in. */
  weeklyTimezone: string;
  /** The zone custom dates are shown and typed in. */
  customTimezone: string;
  /** `User.timezone`, when set. */
  profileTimezone: string | null;
  /** The zone this browser reports. */
  browserTimezone: string | null;
}

/** "January 2025", the custom-date calendar's heading. */
const monthYear = (date: Date) =>
  date.toLocaleString("default", { month: "long", year: "numeric" });

/**
 * What zone the weekly hours above are in, and the two ways it can differ
 * from what the consultant expects: their profile zone, or this browser's.
 */
function WeeklyZoneNotice({
  weeklyTimezone,
  profileTimezone,
  browserTimezone,
}: Readonly<{
  weeklyTimezone: string;
  profileTimezone: string | null;
  browserTimezone: string | null;
}>) {
  // Worth saying only when this device would suggest another zone.
  const isAccountZoneElsewhere =
    profileTimezone !== null &&
    browserTimezone !== null &&
    sameTimeZone(profileTimezone, weeklyTimezone) &&
    !sameTimeZone(browserTimezone, weeklyTimezone);
  return (
    <div className="space-y-2">
      <p className="flex items-center text-sm text-zinc-600">
        <Globe className="w-4 h-4 mr-1 shrink-0" aria-hidden="true" />
        Times are in {weeklyTimezone} and follow daylight saving automatically.
        {isAccountZoneElsewhere && " This is your account's time zone."}
      </p>
      {profileTimezone && !sameTimeZone(profileTimezone, weeklyTimezone) && (
        <Alert>
          <AlertTitle>Weekly hours kept in {weeklyTimezone}</AlertTitle>
          <AlertDescription>
            Your profile timezone is {profileTimezone}, but your weekly hours
            stay in {weeklyTimezone}. Learners are offered them at those clock
            times in {weeklyTimezone}.
          </AlertDescription>
        </Alert>
      )}
      {browserTimezone && !sameTimeZone(browserTimezone, weeklyTimezone) && (
        <Alert>
          <AlertDescription>
            You&apos;re viewing in {browserTimezone}; your schedule is in{" "}
            {weeklyTimezone}.
          </AlertDescription>
        </Alert>
      )}
    </div>
  );
}

/**
 * What zone the custom dates above are in. They are instants typed in the
 * device's zone, so an account zone that differs can put a date on another day.
 */
function CustomZoneNotice({
  customTimezone,
  profileTimezone,
  browserTimezone,
}: Readonly<{
  customTimezone: string;
  profileTimezone: string | null;
  browserTimezone: string | null;
}>) {
  const isDeviceZone =
    browserTimezone !== null && sameTimeZone(browserTimezone, customTimezone);
  return (
    <div className="space-y-2">
      <p className="flex items-center text-sm text-zinc-600">
        <Globe className="w-4 h-4 mr-1 shrink-0" aria-hidden="true" />
        Dates and times are in {customTimezone}
        {isDeviceZone ? ", this device's time zone." : "."}
      </p>
      {profileTimezone && !sameTimeZone(profileTimezone, customTimezone) && (
        <Alert>
          <AlertDescription>
            Your account&apos;s time zone is {profileTimezone}. Custom dates are
            shown and typed in {customTimezone}, so a date here can fall on a
            different day in {profileTimezone}.
          </AlertDescription>
        </Alert>
      )}
    </div>
  );
}

/**
 * Compact stand-in for the schedule type that is NOT selected. Editing is
 * per-type; rendering the inactive editor in full (even faded) doubled the
 * page height — with 40+ custom dates it produced screens of washed-out
 * rows that read as endless empty space.
 */
function InactiveScheduleNote({
  label,
  summary,
}: {
  label: string;
  summary: string;
}) {
  return (
    <div
      aria-live="polite"
      className="rounded-lg border border-dashed border-zinc-300 bg-zinc-50 p-4 text-sm text-zinc-500"
    >
      <p className="font-medium text-zinc-600">{label} is inactive</p>
      <p className="mt-1">
        {summary}. Select this schedule type above to view and edit.
      </p>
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
  currentDate,
  onPrevMonth,
  onNextMonth,
  onToggleCustomDate,
  onAddSlot,
  onUpdateSlot,
  onDeleteSlot,
  onCopyDay,
  weeklyTimezone,
  customTimezone,
  profileTimezone,
  browserTimezone,
}: Readonly<AvailabilityEditorProps>) {
  const renderCalendarDays = () => {
    const daysInMonth = getDaysInMonth(currentDate);
    const firstDayOfMonth = getFirstDayOfMonth(currentDate);
    const days = [];

    for (let i = 0; i < firstDayOfMonth; i++) {
      days.push(<div key={`empty-${i}`} className="p-2"></div>);
    }

    for (let i = 1; i <= daysInMonth; i++) {
      const date = new Date(
        currentDate.getFullYear(),
        currentDate.getMonth(),
        i,
      );
      const dateString = getLocalDateString(date);
      const isSelected = customSlots[dateString] !== undefined;
      // A day that is wholly over cannot be added; one already chosen can still be removed.
      const isOver = dateString < customTodayKey && !isSelected;
      const fullDate = date.toLocaleDateString("en-US", {
        weekday: "long",
        month: "long",
        day: "numeric",
        year: "numeric",
      });
      let dayClass = "hover:bg-zinc-200";
      if (isSelected) dayClass = "hover:bg-zinc-200 bg-zinc-900 text-white";
      if (isOver) dayClass = "text-zinc-400 cursor-not-allowed";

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
        {/* Weekly Schedule */}
        <div className="flex-1">
          <div className="flex items-center justify-between mb-4">
            <Label htmlFor="WEEKLY" className="font-medium flex items-center">
              <Calendar className="w-4 h-4 mr-1" />
              Weekly Recurring
              <span className="ml-2 text-xs text-zinc-500">
                (Shows recurring slots)
              </span>
            </Label>
            <RadioGroupItem id="WEEKLY" value={ScheduleType.WEEKLY} />
          </div>
          {/* Only the ACTIVE schedule type renders its full editor. The old
              opacity-40 treatment still rendered the inactive editor at full
              height — with a season of custom dates that meant screens of
              washed-out rows that read as endless empty space. */}
          {scheduleType === ScheduleType.WEEKLY ? (
            <div className="space-y-4">
              <WeeklyZoneNotice
                weeklyTimezone={weeklyTimezone}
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
            <InactiveScheduleNote
              label="Weekly Recurring"
              summary={`${Object.values(weeklySlots).reduce(
                (n, s) => n + (s?.length ?? 0),
                0,
              )} recurring slot(s) configured`}
            />
          )}
        </div>

        {/* Custom Schedule */}
        <div className="flex-1">
          <div className="flex items-center justify-between mb-4">
            <Label htmlFor="CUSTOM" className="font-medium flex items-center">
              <CalendarDays className="w-4 h-4 mr-1" />
              Custom Schedule
              <span className="ml-2 text-xs text-zinc-500">
                (Shows specific date slots)
              </span>
            </Label>
            <RadioGroupItem id="CUSTOM" value={ScheduleType.CUSTOM} />
          </div>
          {scheduleType !== ScheduleType.CUSTOM ? (
            <InactiveScheduleNote
              label="Custom Schedule"
              summary={`${Object.keys(customSlots).length} date(s) configured`}
            />
          ) : (
            <div className="space-y-4">
              <CustomZoneNotice
                customTimezone={customTimezone}
                profileTimezone={profileTimezone}
                browserTimezone={browserTimezone}
              />
              <div className="calendar-container bg-card border p-4 rounded-lg">
                <div className="flex justify-between items-center mb-4">
                  <button
                    type="button"
                    className="text-zinc-900 hover:bg-zinc-100 p-2 rounded-full"
                    onClick={onPrevMonth}
                    aria-label="Previous month"
                  >
                    &larr;
                  </button>
                  <span className="font-medium">{monthYear(currentDate)}</span>
                  <button
                    type="button"
                    className="text-zinc-900 hover:bg-zinc-100 p-2 rounded-full"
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
                <p className="text-sm text-zinc-600">
                  You have no upcoming dates. Add dates so learners can book
                  you.
                </p>
              )}

              {/* A season of custom dates can run 40+ entries — contain them in
                their own scroll region instead of stretching the page. */}
              {Object.keys(customSlots).length > 0 && (
                <p className="text-xs text-zinc-500">
                  {Object.keys(customSlots).length} date(s) configured
                </p>
              )}
              <div className="max-h-[560px] overflow-y-auto pr-2 space-y-4">
                {Object.keys(customSlots)
                  .sort((a, b) => a.localeCompare(b))
                  .map((dateString) => {
                    // Parse YYYY-MM-DD as a LOCAL date — new Date("YYYY-MM-DD")
                    // is UTC midnight, which renders as the PREVIOUS day for
                    // users in timezones behind UTC.
                    const [year, month, day] = dateString
                      .split("-")
                      .map(Number);
                    const date = new Date(year, month - 1, day);
                    return (
                      <AvailabilityGrid
                        key={dateString}
                        dayKey={dateString}
                        label={date.toLocaleDateString("en-US", {
                          weekday: "long",
                          month: "long",
                          day: "numeric",
                        })}
                        slots={customSlots[dateString]}
                        onAddSlot={onAddSlot}
                        onUpdateSlot={onUpdateSlot}
                        onDeleteSlot={onDeleteSlot}
                      />
                    );
                  })}
              </div>
            </div>
          )}
        </div>
      </RadioGroup>

      {/* Slot Validation Feedback - shared component */}
      <SlotValidationFeedback
        slots={scheduleType === ScheduleType.WEEKLY ? weeklySlots : customSlots}
        className="mt-4"
      />
    </>
  );
}
