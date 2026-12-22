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
 * The zone the wizard's availability step edits both arms in: the zone the
 * onboarding sync stamps weekly rows with, which is the account's when it has
 * one and the device's otherwise.
 */
export function onboardingHoursZone(
  accountZone: string | null | undefined,
  deviceZone: string,
): string {
  return resolveWeeklyTimezone(accountZone || deviceZone);
}

/** The wizard's stored hours as the editor's rows, read in `zone`. */
export function onboardingHoursToEditor(
  stored: OnboardingHours,
  zone: string,
): AvailabilityEditorHours {
  return {
    scheduleType: stored.scheduleType ?? ScheduleType.WEEKLY,
    weeklySlots: weeklyRowsToSlots(
      (stored.weeklySlots ?? []).map((row) => ({
        ...row,
        ...weeklyLocalColumnsForSave(row, zone),
      })),
    ),
    customSlots: customWindowsToSlots(stored.customSlots, zone),
  };
}

/**
 * The editor's rows, typed in `zone`, as the wizard stores them. Both arms are
 * written whichever type is chosen, and only rows that are complete and valid.
 */
export function onboardingHoursFromEditor(
  hours: AvailabilityEditorHours,
  zone: string,
) {
  return {
    scheduleType: hours.scheduleType,
    weeklySlots: buildWeeklySlotsForSave(hours.weeklySlots, zone),
    customSlots: buildCustomSlotsForSave(hours.customSlots, zone),
  };
}
