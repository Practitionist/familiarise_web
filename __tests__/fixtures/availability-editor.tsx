/**
 * The shared hours editor's props for component tests: every handler a mock,
 * every zone Asia/Kolkata, and no rows unless a test passes some.
 */
import type { AvailabilityEditorProps } from "@/components/schedule/AvailabilityEditor";

export const editorHandlers = () => ({
  onScheduleTypeChange: jest.fn(),
  onPrevMonth: jest.fn(),
  onNextMonth: jest.fn(),
  onToggleCustomDate: jest.fn(),
  onAddSlot: jest.fn(),
  onUpdateSlot: jest.fn(),
  onDeleteSlot: jest.fn(),
  onCopyDay: jest.fn(),
});

export function editorProps(
  overrides: Partial<AvailabilityEditorProps> = {},
): AvailabilityEditorProps {
  return {
    scheduleType: "WEEKLY",
    weeklySlots: {},
    customSlots: {},
    customTodayKey: "2026-11-19",
    currentDate: new Date(2026, 10, 1),
    weeklyTimezone: "Asia/Kolkata",
    customTimezone: "Asia/Kolkata",
    profileTimezone: "Asia/Kolkata",
    browserTimezone: "Asia/Kolkata",
    ...editorHandlers(),
    ...overrides,
  };
}

/** A valid row as the editor holds it. */
export const validRow = (startTime: string, endTime: string) => ({
  startTime,
  endTime,
  isValid: true,
});
