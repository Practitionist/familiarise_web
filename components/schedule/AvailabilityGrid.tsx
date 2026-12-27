"use client";

import { useId, type ReactNode } from "react";
import { Plus, X } from "lucide-react";
import { Button } from "components/ui/button";
import { Input } from "components/ui/input";
import { PICKER_STEP_SECONDS } from "@/utils/scheduling-engine/interval-validation";
import { localTimesCrossMidnight } from "@/utils/schedule/overnight";
import { clockLabel } from "@/utils/schedule/week-calendar";
import type { SlotsType } from "@/utils/schedule/types";
import { cn } from "@/utils/tailwind";

interface AvailabilityGridProps {
  /** Slot-map key: lowercase weekday ("monday") or date string ("2026-07-02"). */
  dayKey: string;
  /** The day or date as words; names every control in the group. */
  label: string;
  /** What heads the group on screen; the label when not given. */
  heading?: ReactNode;
  /** The day after, as words, for hours that run overnight. */
  nextDayLabel?: string;
  slots: SlotsType[string] | undefined;
  /** Said in place of rows when there are none. */
  emptyText?: string;
  /** More of the day's buttons, after "Add hours". */
  actions?: ReactNode;
  /** The row the calendar marks. */
  selectedIndex?: number;
  onFocusSlot?: (dayKey: string, index: number) => void;
  onAddSlot: (dayKey: string) => void;
  onUpdateSlot: (
    dayKey: string,
    index: number,
    field: "startTime" | "endTime",
    value: string,
  ) => void;
  onDeleteSlot: (dayKey: string, index: number) => void;
}

const overnightNote = (end: string, nextDayLabel: string) => {
  const [hours, minutes] = end.split(":").map(Number);
  return `Runs overnight, until ${clockLabel(hours * 60 + minutes)} on ${nextDayLabel}`;
};

/**
 * One day's or one date's time ranges, used by the weekly and the custom arm
 * alike. Presentational: the caller (`useAvailabilityEditor`) validates and
 * passes the rows back down.
 *
 * The time inputs step by 15 minutes, the granularity an expert may type; the
 * caller snaps the pair onto the half-hour booking grid before storing it, so
 * the input shows what will be published. A fixed 30-minute step could not: in
 * a :45-offset zone the publishable local values are :15 and :45.
 */
export function AvailabilityGrid({
  dayKey,
  label,
  heading,
  nextDayLabel,
  slots,
  emptyText,
  actions,
  selectedIndex,
  onFocusSlot,
  onAddSlot,
  onUpdateSlot,
  onDeleteSlot,
}: Readonly<AvailabilityGridProps>) {
  const baseId = useId();
  // A closed day stays on one line, whatever the width.
  const closed = !slots?.length && Boolean(emptyText);
  return (
    <div className="flex flex-wrap items-start gap-x-4 gap-y-2 px-4 py-3 sm:px-5">
      <div
        className={cn(
          "flex min-h-10 items-center gap-3 text-sm font-medium",
          closed ? "flex-1 lg:w-36 lg:flex-none" : "w-full lg:w-36",
        )}
      >
        {heading ?? label}
      </div>
      <div
        className={cn(
          "min-w-0 space-y-2",
          closed
            ? "lg:flex-1 lg:basis-[23rem]"
            : "flex-1 basis-full lg:basis-[23rem]",
        )}
      >
        {closed && (
          <p className="flex min-h-10 items-center text-sm text-muted-foreground">
            {emptyText}
          </p>
        )}
        {slots?.map((slot, slotIndex) => {
          const n = slotIndex + 1;
          const errorId = `${baseId}-${slotIndex}-error`;
          const noticeId = `${baseId}-${slotIndex}-notice`;
          const overnightId = `${baseId}-${slotIndex}-overnight`;
          const showError = !slot.isValid && Boolean(slot.errorMessage);
          const overnight =
            nextDayLabel !== undefined &&
            slot.endTime !== "00:00" &&
            localTimesCrossMidnight(slot.startTime, slot.endTime);
          const describedBy =
            [
              showError && errorId,
              slot.snapNotice && noticeId,
              overnight && overnightId,
            ]
              .filter(Boolean)
              .join(" ") || undefined;
          const input = (field: "startTime" | "endTime") => (
            <Input
              type="time"
              aria-label={`${label} ${field === "startTime" ? "start" : "end"}, slot ${n}`}
              aria-invalid={!slot.isValid}
              aria-describedby={describedBy}
              data-slot={
                field === "startTime" ? `${dayKey}-${slotIndex}` : undefined
              }
              value={slot[field]}
              onChange={(e) =>
                onUpdateSlot(dayKey, slotIndex, field, e.target.value)
              }
              onFocus={() => onFocusSlot?.(dayKey, slotIndex)}
              className={cn(
                "h-10 min-w-0 px-2 sm:px-3 [&::-webkit-calendar-picker-indicator]:m-0",
                !slot.isValid && "border-destructive",
              )}
              step={PICKER_STEP_SECONDS}
            />
          );
          return (
            <div key={`${dayKey}-${slotIndex}`} className="space-y-1">
              <div
                className={cn(
                  "grid max-w-md grid-cols-[minmax(0,1fr)_auto_minmax(0,1fr)_auto] items-center gap-1.5 rounded-lg sm:gap-2",
                  selectedIndex === slotIndex && "bg-muted ring-4 ring-muted",
                )}
              >
                {input("startTime")}
                <span className="text-center text-sm text-muted-foreground">
                  to
                </span>
                {input("endTime")}
                <Button
                  type="button"
                  variant="ghost"
                  className="h-10 min-w-10 px-2"
                  onClick={() => onDeleteSlot(dayKey, slotIndex)}
                  aria-label={`Remove slot ${n} for ${label}`}
                >
                  <X className="h-4 w-4 sm:hidden" aria-hidden />
                  <span className="hidden sm:inline">Remove</span>
                </Button>
              </div>
              {showError && (
                <p id={errorId} className="text-sm text-destructive">
                  {slot.errorMessage}
                </p>
              )}
              {overnight && (
                <p
                  id={overnightId}
                  className="text-[13px] text-muted-foreground"
                >
                  {overnightNote(slot.endTime, nextDayLabel)}
                </p>
              )}
              {slot.snapNotice && (
                <p id={noticeId} className="text-sm text-muted-foreground">
                  {slot.snapNotice}
                </p>
              )}
            </div>
          );
        })}
      </div>
      {/* The day's buttons move as one; an open panel takes the whole line. */}
      <div className="flex flex-wrap items-start gap-1 has-[[role=status]]:basis-full has-[fieldset]:basis-full lg:ml-auto">
        <Button
          type="button"
          variant="ghost"
          className="h-10 gap-1 px-2"
          onClick={() => onAddSlot(dayKey)}
        >
          <Plus className="h-4 w-4" aria-hidden />
          Add hours
          <span className="sr-only"> for {label}</span>
        </Button>
        {actions}
      </div>
    </div>
  );
}
