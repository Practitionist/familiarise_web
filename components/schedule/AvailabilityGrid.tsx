"use client";

import { useId } from "react";
import { Button } from "components/ui/button";
import { Input } from "components/ui/input";
import { Label } from "components/ui/label";
import { TrashIcon } from "assets/icons";
import { PICKER_STEP_SECONDS } from "@/utils/scheduling-engine/interval-validation";
import type { SlotsType } from "@/utils/schedule/types";

interface AvailabilityGridProps {
  /** Slot-map key: lowercase weekday ("monday") or date string ("2026-07-02"). */
  dayKey: string;
  /** Human-readable heading for the row group. */
  label: string;
  slots: SlotsType[string] | undefined;
  onAddSlot: (dayKey: string) => void;
  onUpdateSlot: (
    dayKey: string,
    index: number,
    field: "startTime" | "endTime",
    value: string,
  ) => void;
  onDeleteSlot: (dayKey: string, index: number) => void;
}

/**
 * One day's or one date's slot rows, used by the weekly and the custom arm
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
  slots,
  onAddSlot,
  onUpdateSlot,
  onDeleteSlot,
}: AvailabilityGridProps) {
  const baseId = useId();
  return (
    <div className="space-y-2">
      <div className="flex justify-between items-center">
        <Label>{label}</Label>
        <Button
          type="button"
          variant="outline"
          size="sm"
          onClick={() => onAddSlot(dayKey)}
        >
          Add Slot
          <span className="sr-only"> for {label}</span>
        </Button>
      </div>
      {slots?.map((slot, slotIndex) => {
        const n = slotIndex + 1;
        const errorId = `${baseId}-${slotIndex}-error`;
        const noticeId = `${baseId}-${slotIndex}-notice`;
        const showError = !slot.isValid && Boolean(slot.errorMessage);
        const describedBy =
          [showError && errorId, slot.snapNotice && noticeId]
            .filter(Boolean)
            .join(" ") || undefined;
        const inputClass = `min-w-0 ${!slot.isValid ? "border-destructive" : ""}`;
        return (
          <div key={`${dayKey}-${slotIndex}`} className="space-y-2">
            <div className="grid grid-cols-[1fr_auto_1fr_auto] items-center gap-2">
              <Input
                type="time"
                aria-label={`${label} start, slot ${n}`}
                aria-invalid={!slot.isValid}
                aria-describedby={describedBy}
                value={slot.startTime}
                onChange={(e) =>
                  onUpdateSlot(dayKey, slotIndex, "startTime", e.target.value)
                }
                className={inputClass}
                step={PICKER_STEP_SECONDS}
              />
              <span className="text-center text-sm text-muted-foreground">
                to
              </span>
              <Input
                type="time"
                aria-label={`${label} end, slot ${n}`}
                aria-invalid={!slot.isValid}
                aria-describedby={describedBy}
                value={slot.endTime}
                onChange={(e) =>
                  onUpdateSlot(dayKey, slotIndex, "endTime", e.target.value)
                }
                className={inputClass}
                step={PICKER_STEP_SECONDS}
              />
              <button
                type="button"
                onClick={() => onDeleteSlot(dayKey, slotIndex)}
                className="rounded p-1 hover:bg-accent justify-self-center"
                aria-label={`Delete slot ${n} for ${label}`}
              >
                <TrashIcon className="h-5 w-5" />
              </button>
            </div>
            {showError && (
              <p id={errorId} className="text-sm text-destructive">
                {slot.errorMessage}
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
  );
}
