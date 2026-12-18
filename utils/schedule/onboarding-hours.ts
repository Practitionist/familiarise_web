import { ScheduleType } from "@prisma/client";
import { weeklyLocalColumnsForSave } from "@/lib/scheduling/weeklyUtcOffset";
import {
  customWindowsToSlots,
  weeklyRowsToSlots,
} from "@/utils/schedule/editor-slots";
import {
  buildCustomSlotsForSave,
  buildWeeklySlotsForSave,
} from "@/utils/schedule/formatting";
import type {
  AvailabilityEditorHours,
  AvailabilityEditorZones,
  CustomSlot,
  WeeklySlot,
} from "@/utils/schedule/types";

/** Hours as the onboarding wizard keeps and submits them. */
export interface OnboardingHours {
  scheduleType?: ScheduleType;
  /** The typed weekday, verbatim, with UTC minutes. */
  weeklySlots?: readonly WeeklySlot[];
  /** Instants. */
  customSlots?: readonly CustomSlot[];
}

/** The wizard's stored hours as the editor's rows, each arm read in its own zone. */
export function onboardingHoursToEditor(
  stored: OnboardingHours,
  { weeklyTimezone, customTimezone }: AvailabilityEditorZones,
): AvailabilityEditorHours {
  return {
    scheduleType: stored.scheduleType ?? ScheduleType.WEEKLY,
    weeklySlots: weeklyRowsToSlots(
      (stored.weeklySlots ?? []).map((row) => ({
        ...row,
        ...weeklyLocalColumnsForSave(row, weeklyTimezone),
      })),
    ),
    customSlots: customWindowsToSlots(stored.customSlots, customTimezone),
  };
}

/**
 * The editor's rows as the wizard stores them. Both arms are written whichever
 * type is chosen, and only rows that are complete and valid.
 */
export function onboardingHoursFromEditor(
  hours: AvailabilityEditorHours,
  { weeklyTimezone, customTimezone }: AvailabilityEditorZones,
) {
  return {
    scheduleType: hours.scheduleType,
    weeklySlots: buildWeeklySlotsForSave(hours.weeklySlots, weeklyTimezone),
    customSlots: buildCustomSlotsForSave(hours.customSlots, customTimezone),
  };
}
