/** A single time slot with start/end times in HH:MM format and validation state. */
export interface SlotType {
  startTime: string; // HH:MM format
  endTime: string; // HH:MM format
  isValid: boolean;
  errorMessage?: string;
  /** True when the slot was overnight in UTC (startDay !== endDay) but appears
   *  same-day after local-time conversion. Preserves overnight semantics on save. */
  isOvernightUTC?: boolean;
  /** One line saying the half-hour grid moved the typed time; editor display only. */
  snapNotice?: string;
}

/** Map of day/date keys to arrays of time slots (e.g., { "monday": [...], "2024-01-15": [...] }). */
export type SlotsType = Record<string, SlotType[]>;

import { DayOfWeek, ScheduleType } from "@prisma/client";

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

/** Weekly slot in UTC-minute format — consumed by the onboarding server action. */
export interface WeeklySlot {
  startDay: DayOfWeek;
  endDay: DayOfWeek;
  startTimeUtc: number; // 0–1439; always <= endTimeUtc (no cross-midnight single records)
  endTimeUtc: number;
}

/** Custom (date-specific) slot as ISO strings — consumed by the onboarding server action. */
export interface CustomSlot {
  startsAt: string; // ISO 8601
  endsAt: string; // ISO 8601
}

/** Aggregated validation and statistics feedback for a set of slots. */
export interface ValidationFeedback {
  isValid: boolean;
  errors: string[];
  validSlots: number;
  totalSlots: number;
  invalidSlots: number;
  overnightSlots: number;
  totalDurationHours: number;
  hasSlots: boolean;
}
