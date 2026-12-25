"use client";

import { ScheduleType } from "@prisma/client";
import { startTransition, useCallback, useRef, useState } from "react";
import { validateTimeSlot } from "@/utils/scheduling-engine/interval-validation";
import {
  gridSnapNotice,
  normaliseSlotToSchedulingGrid,
} from "@/utils/schedule/formatting";
import {
  calendarMonthAt,
  copyDayWindows,
  customDateKey,
} from "@/utils/schedule/editor-slots";
import { addDayRange } from "@/utils/schedule/week-calendar";
import type {
  AvailabilityEditorHours,
  SlotsType,
} from "@/utils/schedule/types";

const EMPTY_SLOT = { startTime: "", endTime: "", isValid: false };

/**
 * The hours editor's state: both arms' rows, the schedule type and the
 * custom-date month on screen. `timezone` is the schedule's zone: weekly hours
 * and custom dates alike are typed, snapped and dated in it. The hook knows
 * nothing about where hours are loaded from or saved to; the Availability page
 * and the onboarding wizard each wire their own persistence around it.
 */
export function useAvailabilityEditor(
  initialScheduleType: ScheduleType,
  timezone: string,
) {
  const [weeklySlots, setWeeklySlots] = useState<SlotsType>({});
  const [customSlots, setCustomSlots] = useState<SlotsType>({});
  // Months away from the month today falls in, in the schedule's zone.
  const [monthOffset, setMonthOffset] = useState(0);
  const [scheduleType, setScheduleType] =
    useState<ScheduleType>(initialScheduleType);

  // The hours of days switched off, so switching one on again gives them back.
  const closedDays = useRef<SlotsType>({});
  // Set by every edit, cleared when a whole schedule is installed.
  const edited = useRef(false);
  const hasEdits = useCallback(() => edited.current, []);

  /** Puts one whole schedule in the editor and forgets earlier edits. */
  const install = useCallback((hours: AvailabilityEditorHours) => {
    edited.current = false;
    closedDays.current = {};
    setWeeklySlots(hours.weeklySlots);
    setCustomSlots(hours.customSlots);
    setScheduleType(hours.scheduleType);
  }, []);

  /** Selects a schedule type. Both arms keep their rows; the caller saves the selected one. */
  const changeScheduleType = useCallback((next: ScheduleType) => {
    edited.current = true;
    startTransition(() => setScheduleType(next));
  }, []);

  const handleAddSlot = useCallback(
    (day: string) => {
      edited.current = true;
      startTransition(() => {
        const updateSlots = (prev: SlotsType) => ({
          ...prev,
          [day]: [...(prev[day] || []), { ...EMPTY_SLOT }],
        });
        if (scheduleType === ScheduleType.WEEKLY) {
          setWeeklySlots(updateSlots);
        } else {
          setCustomSlots(updateSlots);
        }
      });
    },
    [scheduleType],
  );

  const handleUpdateSlot = useCallback(
    (
      day: string,
      index: number,
      field: "startTime" | "endTime",
      value: string,
    ) => {
      edited.current = true;
      startTransition(() => {
        const currentSlots =
          scheduleType === ScheduleType.WEEKLY ? weeklySlots : customSlots;
        const setSlots =
          scheduleType === ScheduleType.WEEKLY
            ? setWeeklySlots
            : setCustomSlots;
        // Snapped onto the half-hour booking grid before validating, so the row
        // validated and shown is the row that will be published. Both ends move
        // by the same amount, which keeps the typed duration.
        const typedSlot = {
          ...currentSlots[day][index],
          [field]: value,
          isOvernightUTC: undefined,
        };
        // A custom date snaps with its own date's offset, the one the save uses.
        const snappedSlot = normaliseSlotToSchedulingGrid(
          typedSlot,
          timezone,
          scheduleType === ScheduleType.CUSTOM ? day : undefined,
        );
        const editedSlot = {
          ...snappedSlot,
          snapNotice: gridSnapNotice(typedSlot, snappedSlot),
        };
        const validationResult = validateTimeSlot(
          editedSlot,
          currentSlots[day]?.filter((_, i) => i !== index) || [],
        );
        setSlots((prev) => ({
          ...prev,
          [day]: [
            ...(prev[day] || []).slice(0, index),
            validationResult,
            ...(prev[day] || []).slice(index + 1),
          ],
        }));
      });
    },
    [scheduleType, weeklySlots, customSlots, timezone],
  );

  const handleDeleteSlot = useCallback(
    (day: string, index: number) => {
      edited.current = true;
      startTransition(() => {
        const deleteSlot = (prev: SlotsType) => {
          const updatedSlots = {
            ...prev,
            [day]: prev[day].filter((_, i) => i !== index),
          };
          if (updatedSlots[day].length === 0) delete updatedSlots[day];
          return updatedSlots;
        };
        if (scheduleType === ScheduleType.WEEKLY) {
          setWeeklySlots(deleteSlot);
        } else {
          setCustomSlots(deleteSlot);
        }
      });
    },
    [scheduleType],
  );

  /** Replaces each of `toDays`' weekly hours with a copy of `fromDay`'s. */
  const handleCopyDay = useCallback((fromDay: string, toDays: string[]) => {
    edited.current = true;
    startTransition(() => {
      setWeeklySlots((prev) => copyDayWindows(prev, fromDay, toDays));
    });
  }, []);

  /** Opens or closes a weekly day. */
  const handleSetDayOpen = useCallback(
    (day: string, open: boolean) => {
      edited.current = true;
      if (!open) closedDays.current[day] = weeklySlots[day] ?? [];
      startTransition(() => {
        setWeeklySlots((prev) => {
          const next = { ...prev };
          if (!open) delete next[day];
          else if (closedDays.current[day]?.length) {
            next[day] = closedDays.current[day];
          } else next[day] = [{ ...EMPTY_SLOT }];
          return next;
        });
      });
    },
    [weeklySlots],
  );

  /** Adds a range dragged onto a weekly day, or says why it cannot. */
  const handleAddRange = useCallback(
    (day: string, from: number, to: number) => {
      const result = addDayRange(weeklySlots, day, from, to, timezone);
      if ("slots" in result) {
        edited.current = true;
        startTransition(() => setWeeklySlots(result.slots));
      }
      return result;
    },
    [weeklySlots, timezone],
  );

  const handlePrevMonth = useCallback(() => {
    setMonthOffset((offset) => offset - 1);
  }, []);

  const handleNextMonth = useCallback(() => {
    setMonthOffset((offset) => offset + 1);
  }, []);

  const handleToggleCustomDate = useCallback(
    (dateString: string, isSelected: boolean) => {
      edited.current = true;
      startTransition(() => {
        setCustomSlots((prev) => {
          const next = { ...prev };
          if (isSelected) {
            delete next[dateString];
          } else {
            next[dateString] = [{ ...EMPTY_SLOT }];
          }
          return next;
        });
      });
    },
    [],
  );

  // Today in the schedule's zone; an earlier day is wholly over.
  const customTodayKey = customDateKey(new Date(), timezone);

  return {
    scheduleType,
    weeklySlots,
    customSlots,
    /** The rows of the arm the schedule type names. */
    activeSlots:
      scheduleType === ScheduleType.WEEKLY ? weeklySlots : customSlots,
    calendarMonth: calendarMonthAt(customTodayKey, monthOffset),
    customTodayKey,
    hasEdits,
    install,
    changeScheduleType,
    handleAddSlot,
    handleUpdateSlot,
    handleDeleteSlot,
    handleCopyDay,
    handleSetDayOpen,
    handleAddRange,
    handlePrevMonth,
    handleNextMonth,
    handleToggleCustomDate,
  };
}
