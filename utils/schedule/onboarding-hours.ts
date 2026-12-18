import { ScheduleType } from "@prisma/client";
import {
  resolveWeeklyTimezone,
  weeklyLocalColumnsForSave,
} from "@/lib/scheduling/weeklyUtcOffset";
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

/**
 * The zones the wizard's availability step edits in. Weekly hours use the zone
 * the onboarding sync keeps them in: the account's when it has one, else the
 * device's. Custom dates are instants typed in the device's zone.
 */
export function onboardingHoursZones(
  accountZone: string | null | undefined,
  deviceZone: string,
): AvailabilityEditorZones {
  return {
    weeklyTimezone: resolveWeeklyTimezone(accountZone || deviceZone),
    customTimezone: deviceZone,
  };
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
