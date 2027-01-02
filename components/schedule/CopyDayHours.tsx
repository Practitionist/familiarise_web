"use client";

import { useId, useRef, useState } from "react";
import { Button } from "components/ui/button";
import { DAYS_OF_WEEK, formatDayDisplay } from "@/utils/dateTimeUtils";
import type { SlotsType } from "@/utils/schedule/types";

interface CopyDayHoursProps {
  /** Lowercase weekday whose hours are copied ("monday"). */
  dayKey: string;
  /** That day as the editor prints it ("Monday"). */
  label: string;
  weeklySlots: SlotsType;
  onCopyDay: (fromDay: string, toDays: string[]) => void;
}

/**
 * "Copy" on one weekly day. Offered only when the day has hours and none is
 * marked wrong; the copy happens once the expert has ticked the days and
 * confirmed, and a ticked day's own hours are replaced. The panel and its
 * result take their own line in the day's wrapping row.
 */
export function CopyDayHours({
  dayKey,
  label,
  weeklySlots,
  onCopyDay,
}: Readonly<CopyDayHoursProps>) {
  const baseId = useId();
  const trigger = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const [chosen, setChosen] = useState<string[]>([]);
  const [copiedTo, setCopiedTo] = useState<string | null>(null);

  const rows = weeklySlots[dayKey] ?? [];
  if (rows.length === 0 || rows.some((row) => !row.isValid)) return null;

  const otherDays = DAYS_OF_WEEK.map((day) => ({
    key: day.toLowerCase(),
    name: formatDayDisplay(day),
  })).filter((day) => day.key !== dayKey);

  // Closing removes the focused button, so focus goes back to the control that opened the panel.
  const close = () => {
    setOpen(false);
    setChosen([]);
    trigger.current?.focus();
  };

  const confirm = () => {
    // Sent in week order, whatever order the days were ticked in.
    const days = otherDays.filter((day) => chosen.includes(day.key));
    onCopyDay(
      dayKey,
      days.map((day) => day.key),
    );
    setCopiedTo(days.map((day) => day.name).join(", "));
    close();
  };

  return (
    <>
      <Button
        ref={trigger}
        type="button"
        variant="ghost"
        className="h-10 px-2"
        aria-label={`Copy ${label}'s hours to other days`}
        aria-expanded={open}
        aria-controls={open ? `${baseId}-panel` : undefined}
        onClick={() => {
          setCopiedTo(null);
          if (open) close();
          else setOpen(true);
        }}
      >
        Copy
      </Button>
      {open && (
        <fieldset
          id={`${baseId}-panel`}
          className="basis-full space-y-3 rounded-lg border p-3"
        >
          <legend className="px-1 text-sm font-medium">
            Copy {label}&apos;s hours to
          </legend>
          <ul className="flex flex-wrap gap-x-5">
            {otherDays.map((day) => {
              const held = weeklySlots[day.key]?.length ?? 0;
              const noteId = `${baseId}-${day.key}-note`;
              return (
                <li
                  key={day.key}
                  className="flex min-h-10 items-center gap-2 text-sm"
                >
                  <input
                    id={`${baseId}-${day.key}`}
                    type="checkbox"
                    className="h-4 w-4 accent-primary"
                    aria-describedby={held > 0 ? noteId : undefined}
                    checked={chosen.includes(day.key)}
                    onChange={(e) =>
                      setChosen((prev) =>
                        e.target.checked
                          ? [...prev, day.key]
                          : prev.filter((key) => key !== day.key),
                      )
                    }
                  />
                  <label
                    htmlFor={`${baseId}-${day.key}`}
                    className="flex min-h-10 items-center"
                  >
                    {day.name}
                  </label>
                  {held > 0 && (
                    <span id={noteId} className="text-xs text-muted-foreground">
                      Replaces the {held} {held === 1 ? "slot" : "slots"} on{" "}
                      {day.name}
                    </span>
                  )}
                </li>
              );
            })}
          </ul>
          <div className="flex gap-2">
            <Button
              type="button"
              className="h-10"
              disabled={chosen.length === 0}
              onClick={confirm}
            >
              Copy hours
            </Button>
            <Button
              type="button"
              variant="outline"
              className="h-10"
              onClick={close}
            >
              Cancel
            </Button>
          </div>
        </fieldset>
      )}
      {copiedTo && (
        <output className="block basis-full text-sm text-muted-foreground">
          Copied {label}&apos;s hours to {copiedTo}.
        </output>
      )}
    </>
  );
}
