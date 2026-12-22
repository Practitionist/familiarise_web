"use client";

import { Alert, AlertDescription, AlertTitle } from "components/ui/alert";
import { Calendar } from "lucide-react";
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
 * The Availability page's section: its heading, the schedule-type lock and the
 * shared hours editor. All slot state and the save live in
 * useConsultantSettingsForm.
 */
export function AvailabilitySection({
  canSwitchSchedule,
  scheduleSwitchBlockedReason,
  ...editor
}: Readonly<AvailabilitySectionProps>) {
  return (
    <div>
      <h2 className="text-2xl font-bold mb-3">Availability Settings</h2>
      <p className="text-sm text-zinc-600 mb-8">
        Configure your availability and scheduling preferences
      </p>

      <div className="mb-4 p-4 bg-blue-50 border border-blue-200 rounded-lg">
        <h3 className="font-medium text-blue-900 mb-2 flex items-center">
          <Calendar className="w-4 h-4 inline mr-1" />
          Schedule Type Filtering
        </h3>
        <p className="text-sm text-blue-700">
          <strong>Important:</strong> Learners will only see slots from your
          selected schedule type. Choose &quot;Weekly Recurring&quot; for
          regular appointments or &quot;Custom Schedule&quot; for specific dates
          only.
        </p>
      </div>

      {!canSwitchSchedule && (
        <Alert variant="destructive" className="mb-4">
          <AlertTitle>Schedule Type Locked</AlertTitle>
          <AlertDescription>
            {scheduleSwitchBlockedReason ?? SCHEDULE_LOCK_FALLBACK}
          </AlertDescription>
        </Alert>
      )}

      <AvailabilityEditor {...editor} />
    </div>
  );
}
