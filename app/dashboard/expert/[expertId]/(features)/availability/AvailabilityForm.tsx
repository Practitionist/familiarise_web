"use client";

import type { TExpertProfile } from "types/expert";
import { DashboardContent } from "@/components/dashboard/PageScaffold";
import type { BookedTime } from "@/utils/schedule/week-calendar";
import { ExpertSettingsLoader } from "../settings/ExpertSettingsLoader";
import { AvailabilitySkeleton } from "./AvailabilitySkeleton";
import { AvailabilitySection } from "../settings/sections/AvailabilitySection";
import { SettingsFormActions } from "../settings/SettingsFormActions";
import { AvailabilitySaveConfirm } from "../settings/AvailabilitySaveConfirm";
import { useExpertSettingsForm } from "../settings/use-expert-settings-form";

/** Loads the profile the form edits; the server page hands it the booked times. */
export function AvailabilityLoader({
  expertId,
  bookings,
}: Readonly<{ expertId: string; bookings: BookedTime[] | null }>) {
  return (
    <DashboardContent>
      <ExpertSettingsLoader
        expertId={expertId}
        skeleton={<AvailabilitySkeleton />}
      >
        {(expert) => <AvailabilityForm expert={expert} bookings={bookings} />}
      </ExpertSettingsLoader>
    </DashboardContent>
  );
}

/** The Availability page's form: the hours section, the save bar and the save's confirm dialog. */
export function AvailabilityForm({
  expert,
  bookings,
}: Readonly<{ expert: TExpertProfile; bookings: BookedTime[] | null }>) {
  const form = useExpertSettingsForm(expert, {
    scheduleSwitch: true,
    hours: true,
  });

  if (form.timezoneLoading) return <AvailabilitySkeleton />;

  return (
    <>
      <form
        onSubmit={form.handleSubmit}
        className="space-y-6"
        aria-label="Availability form"
      >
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
          onSetDayOpen={form.handleSetDayOpen}
          calendar={{ bookings, onAddRange: form.handleAddRange }}
          timezone={form.scheduleTimezone}
          profileTimezone={form.profileTimezone}
          browserTimezone={form.browserTimezone}
        />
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
        expertId={expert.id}
        preview={form.pendingSave?.preview ?? null}
        saved={form.pendingSave?.saved ?? false}
        reloadFailed={form.hoursReloadFailed}
        onConfirm={form.confirmPendingSave}
        onClose={form.cancelPendingSave}
      />
    </>
  );
}
