import { ScheduleType } from "@prisma/client";
import React, { useEffect, useId } from "react";
import { z } from "zod";
import { AvailabilityEditor } from "@/components/schedule/AvailabilityEditor";
import { Button } from "@/components/ui/button";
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
      <div className="flex items-center justify-center min-h-[400px]">
        <div className="text-center">
          <div className="w-8 h-8 border-4 border-t-primary border-r-primary border-b-muted border-l-muted rounded-full animate-spin mb-4"></div>
          <p className="text-muted-foreground">Detecting timezone...</p>
        </div>
      </div>
    );
  }

  return (
    <form onSubmit={handleSubmit} className="space-y-6">
      <div className="space-y-4">
        <h3 className="text-sm font-medium text-muted-foreground uppercase tracking-wide">
          Availability Schedule
        </h3>
        <p className="text-sm text-muted-foreground">
          Choose how you&apos;d like to schedule your appointments.
        </p>
      </div>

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
        <p id={emptyHintId} className="text-sm text-muted-foreground">
          Add at least one window of 30 minutes to 12 hours to continue.
        </p>
      )}

      <div className="flex gap-4 pt-4">
        <Button
          type="button"
          onClick={onBack}
          variant="outline"
          className="flex-1"
        >
          Back
        </Button>
        <Button
          type="submit"
          disabled={blocked}
          aria-describedby={hasRows ? undefined : emptyHintId}
          className="flex-1"
        >
          Continue
        </Button>
      </div>
    </form>
  );
};

export default ExpertAvailabilityStep;
