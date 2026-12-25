"use client";

import { Alert, AlertDescription, AlertTitle } from "components/ui/alert";
import {
  AvailabilityEditor,
  type AvailabilityEditorProps,
} from "@/components/schedule/AvailabilityEditor";
import { SCHEDULE_LOCK_FALLBACK } from "../schedule-lock";

interface AvailabilitySectionProps extends AvailabilityEditorProps {
  canSwitchSchedule: boolean;
  scheduleSwitchBlockedReason: string | null;
}

/**
 * The Availability page's section: the schedule-type lock and the shared hours
 * editor. All slot state and the save live in
 * useExpertSettingsForm.
 */
export function AvailabilitySection({
  canSwitchSchedule,
  scheduleSwitchBlockedReason,
  ...editor
}: Readonly<AvailabilitySectionProps>) {
  return (
    <div className="space-y-4">
      {!canSwitchSchedule && (
        <Alert variant="destructive" className="text-red-700 dark:text-red-300">
          <AlertTitle>Schedule type locked</AlertTitle>
          <AlertDescription>
            {scheduleSwitchBlockedReason ?? SCHEDULE_LOCK_FALLBACK}
          </AlertDescription>
        </Alert>
      )}

      <AvailabilityEditor {...editor} />
    </div>
  );
}
