"use client";

import type { TConsultantProfile } from "types/consultant";
import { Card, CardContent } from "@/components/ui/card";
import { SettingsBodySkeleton } from "@/components/dashboard/DashboardSkeletons";
import { AvailabilitySection } from "../settings/sections/AvailabilitySection";
import { SettingsFormActions } from "../settings/SettingsFormActions";
import { AvailabilitySaveConfirm } from "../settings/AvailabilitySaveConfirm";
import { useConsultantSettingsForm } from "../settings/use-consultant-settings-form";

/** The Availability page's form: the hours section, the save bar and the save's confirm dialog. */
export function AvailabilityForm({
  consultant,
}: Readonly<{ consultant: TConsultantProfile }>) {
  const form = useConsultantSettingsForm(consultant, {
    scheduleSwitch: true,
    hours: true,
  });

  if (form.timezoneLoading) return <SettingsBodySkeleton />;

  return (
    <>
      <form
        onSubmit={form.handleSubmit}
        className="space-y-6"
        aria-label="Availability form"
      >
        <Card>
          <CardContent className="p-6 space-y-8">
            <AvailabilitySection
              scheduleType={form.scheduleType}
              canSwitchSchedule={form.canSwitchSchedule}
              scheduleSwitchBlockedReason={form.scheduleSwitchBlockedReason}
              onScheduleTypeChange={form.handleScheduleTypeChange}
              weeklySlots={form.weeklySlots}
              customSlots={form.customSlots}
              customTodayKey={form.customTodayKey}
              calendarMonth={form.calendarMonth}
              onPrevMonth={form.handlePrevMonth}
              onNextMonth={form.handleNextMonth}
              onToggleCustomDate={form.handleToggleCustomDate}
              onAddSlot={form.handleAddSlot}
              onUpdateSlot={form.handleUpdateSlot}
              onDeleteSlot={form.handleDeleteSlot}
              onCopyDay={form.handleCopyDay}
              timezone={form.scheduleTimezone}
              profileTimezone={form.profileTimezone}
              browserTimezone={form.browserTimezone}
            />
          </CardContent>
        </Card>
        <SettingsFormActions
          isSaving={form.isSaving}
          onReset={form.reset}
          pinned
          unsaved={form.hasUnsavedHours}
          resetLabel={form.resetLabel}
          saveBlockedReason={form.saveBlockedReason}
        />
      </form>
      {/* Outside the form: the dialog's own submit must not resubmit it. */}
      <AvailabilitySaveConfirm
        consultantId={consultant.id}
        preview={form.pendingSave?.preview ?? null}
        saved={form.pendingSave?.saved ?? false}
        reloadFailed={form.hoursReloadFailed}
        onConfirm={form.confirmPendingSave}
        onClose={form.cancelPendingSave}
      />
    </>
  );
}
