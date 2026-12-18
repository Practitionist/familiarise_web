"use client";

import { ScheduleType } from "@prisma/client";
import { startTransition, useCallback, useRef, useState } from "react";
import { validateTimeSlot } from "@/utils/scheduling-engine/interval-validation";
import {
  gridSnapNotice,
  normaliseSlotToSchedulingGrid,
} from "@/utils/schedule/formatting";
import { copyDayWindows, customDateKey } from "@/utils/schedule/editor-slots";
import type { SlotsType } from "@/utils/schedule/types";

/** One whole schedule as the editor holds it. */
export interface AvailabilityEditorHours {
  scheduleType: ScheduleType;
  weeklySlots: SlotsType;
  customSlots: SlotsType;
}

/** The zone each arm's clock times are typed and snapped in. */
export interface AvailabilityEditorZones {
  weeklyTimezone: string;
  customTimezone: string;
}

const EMPTY_SLOT = { startTime: "", endTime: "", isValid: false };

/**
 * The hours editor's state: both arms' rows, the schedule type and the
 * custom-date month on screen. It knows nothing about where hours are loaded
 * from or saved to; the Availability page and the onboarding wizard each wire
 * their own persistence around it.
 */
export function useAvailabilityEditor(
  initialScheduleType: ScheduleType,
  { weeklyTimezone, customTimezone }: AvailabilityEditorZones,
) {
  const [weeklySlots, setWeeklySlots] = useState<SlotsType>({});
  const [customSlots, setCustomSlots] = useState<SlotsType>({});
  const [currentDate, setCurrentDate] = useState(new Date());
  const [scheduleType, setScheduleType] =
    useState<ScheduleType>(initialScheduleType);

  // Set by every edit, cleared when a whole schedule is installed.
  const edited = useRef(false);
  const hasEdits = useCallback(() => edited.current, []);

  /** Puts one whole schedule in the editor and forgets earlier edits. */
  const install = useCallback((hours: AvailabilityEditorHours) => {
    edited.current = false;
    setWeeklySlots(hours.weeklySlots);
    setCustomSlots(hours.customSlots);
    setScheduleType(hours.scheduleType);
  }, []);

  const changeScheduleType = useCallback((next: ScheduleType) => {
    edited.current = true;
    startTransition(() => setScheduleType(next));
  }, []);

  /** Empties one arm's rows. */
  const clearArm = useCallback((arm: ScheduleType) => {
    edited.current = true;
    startTransition(() => {
      if (arm === ScheduleType.WEEKLY) setWeeklySlots({});
      else setCustomSlots({});
    });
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
        const snappedSlot = normaliseSlotToSchedulingGrid(
          typedSlot,
          scheduleType === ScheduleType.WEEKLY
            ? weeklyTimezone
            : customTimezone,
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
    [scheduleType, weeklySlots, customSlots, customTimezone, weeklyTimezone],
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

  const handlePrevMonth = useCallback(() => {
    setCurrentDate(
      (prev) => new Date(prev.getFullYear(), prev.getMonth() - 1, 1),
    );
  }, []);

  const handleNextMonth = useCallback(() => {
    setCurrentDate(
      (prev) => new Date(prev.getFullYear(), prev.getMonth() + 1, 1),
    );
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

  return {
    scheduleType,
    weeklySlots,
    customSlots,
    /** The rows of the arm the schedule type names. */
    activeSlots:
      scheduleType === ScheduleType.WEEKLY ? weeklySlots : customSlots,
    currentDate,
    // Today in the zone custom dates are edited in; an earlier day is wholly over.
    customTodayKey: customDateKey(new Date(), customTimezone),
    hasEdits,
    install,
    changeScheduleType,
    clearArm,
    handleAddSlot,
    handleUpdateSlot,
    handleDeleteSlot,
    handleCopyDay,
    handlePrevMonth,
    handleNextMonth,
    handleToggleCustomDate,
  };
}
