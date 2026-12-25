import { ScheduleType } from "@prisma/client";
import React, { useEffect, useId } from "react";
import { z } from "zod";
import { AvailabilityEditor } from "@/components/schedule/AvailabilityEditor";
import { MUTED, STEP_BUTTON, StepActions } from "@/components/onboarding/parts";
import { useAvailabilityEditor } from "@/hooks/scheduling/use-availability-editor";
import { scrollToFirstErrorSoon } from "@/lib/forms/scroll-to-first-error";
import {
  OnboardingFormData,
  PreferredScheduleFormSchema,
} from "@/utils/onboarding";
import {
  onboardingHoursFromEditor,
  onboardingHoursToEditor,
} from "@/utils/schedule/onboarding-hours";
import { availabilitySaveBlocker } from "@/utils/scheduling-engine/interval-validation";
import { useOnboardingHoursZone } from "../use-onboarding-hours-zone";

interface Props {
  onNext: (data: Partial<OnboardingFormData>) => void;
  onBack: () => void;
  initialData: Partial<OnboardingFormData>;
  /** Field-level autosave: the hours as they are edited. */
  onDraftChange?: (partial: Record<string, unknown>) => void;
}

const scheduleTypeSchema = z.nativeEnum(ScheduleType);

/**
 * The wizard's availability step: the hours editor the Availability page
 * mounts, around the wizard's own persistence. Complete rows reach the draft as
 * they are typed; Continue validates the whole step.
 */
const ExpertAvailabilityStep: React.FC<Props> = ({
  onNext,
  onBack,
  initialData,
  onDraftChange,
}) => {
  const accountZone = initialData.timezone || null;
  const {
    zone,
    deviceZone,
    isLoading: timezoneLoading,
  } = useOnboardingHoursZone(accountZone);
  const editor = useAvailabilityEditor(
    initialData.scheduleType ?? ScheduleType.WEEKLY,
    zone,
  );
  const { install, hasEdits } = editor;
  const emptyHintId = useId();

  // An untouched step shows the hours the wizard holds; an edited one keeps its rows.
  useEffect(() => {
    if (timezoneLoading || !deviceZone || hasEdits()) return;
    install(onboardingHoursToEditor(initialData, zone));
  }, [initialData, zone, deviceZone, timezoneLoading, install, hasEdits]);

  const { scheduleType, weeklySlots, customSlots } = editor;
  useEffect(() => {
    if (!hasEdits()) return;
    onDraftChange?.(
      onboardingHoursFromEditor(
        { scheduleType, weeklySlots, customSlots },
        zone,
      ),
    );
  }, [scheduleType, weeklySlots, customSlots, zone, hasEdits, onDraftChange]);

  const hasRows = Object.keys(editor.activeSlots).length > 0;
  const blocked = availabilitySaveBlocker(editor.activeSlots) !== null;

  const handleSubmit = (event: React.FormEvent) => {
    event.preventDefault();
    if (blocked) return;
    const hours = PreferredScheduleFormSchema.safeParse(
      onboardingHoursFromEditor(editor, zone),
    );
    if (!hours.success) {
      scrollToFirstErrorSoon();
      return;
    }
    onNext(hours.data);
  };

  if (timezoneLoading) {
    return (
      <p role="status" className="min-h-[400px] py-8 text-lg">
        Detecting timezone...
      </p>
    );
  }

  return (
    <form onSubmit={handleSubmit} className="space-y-5">
      <AvailabilityEditor
        scheduleType={editor.scheduleType}
        onScheduleTypeChange={(value) => {
          const next = scheduleTypeSchema.safeParse(value);
          if (next.success) editor.changeScheduleType(next.data);
        }}
        weeklySlots={editor.weeklySlots}
        customSlots={editor.customSlots}
        customTodayKey={editor.customTodayKey}
        calendarMonth={editor.calendarMonth}
        onPrevMonth={editor.handlePrevMonth}
        onNextMonth={editor.handleNextMonth}
        onToggleCustomDate={editor.handleToggleCustomDate}
        onAddSlot={editor.handleAddSlot}
        onUpdateSlot={editor.handleUpdateSlot}
        onDeleteSlot={editor.handleDeleteSlot}
        onCopyDay={editor.handleCopyDay}
        onSetDayOpen={editor.handleSetDayOpen}
        readyText="Ready to continue"
        timezone={zone}
        profileTimezone={accountZone}
        browserTimezone={deviceZone}
      />

      {!hasRows && (
        <p id={emptyHintId} className={MUTED}>
          Add at least one window of 30 minutes to 12 hours to continue.
        </p>
      )}

      <StepActions onBack={onBack}>
        <button
          type="submit"
          disabled={blocked}
          aria-describedby={hasRows ? undefined : emptyHintId}
          className={STEP_BUTTON}
        >
          Continue
        </button>
      </StepActions>
    </form>
  );
};

export default ExpertAvailabilityStep;
