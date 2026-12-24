"use client";

import { useRouter } from "next/navigation";
import { TimePicker } from "@/components/scheduling/TimePicker";
import {
  rescheduleExpertPolicy,
  type TimePickerSubject,
} from "@/components/scheduling/time-picker-policy";
import { useExpertEventActions } from "../../components/useExpertEventActions";
import type { BookingTypeLabel } from "@/lib/scheduling/time-picker-subject";
import { useSetBreadcrumbLabel } from "@/components/dashboard/breadcrumb-override";

/**
 * The expert half of the reschedule page.
 *
 * It exists because the expert's appointments surface used to mount the
 * LEARNER's dialog. Sending it to the learner route instead would 403 on
 * that route's `requirePersonalProfileAccess("learner", …)`, so retiring the
 * dialog without this would leave experts unable to reschedule at all.
 */
export function RescheduleClient({
  expertId,
  appointmentId,
  title,
  typeLabel,
  subject,
  settled,
  backHref,
}: Readonly<{
  expertId: string;
  appointmentId: string;
  title: string;
  typeLabel: BookingTypeLabel;
  subject: TimePickerSubject;
  /** Paid or free; an unpaid booking's new times need the 2-hour lead. */
  settled: boolean;
  backHref: string;
}>) {
  const router = useRouter();
  // Replaces the generic "reschedule" crumb with the booking's own name (#1064).
  useSetBreadcrumbLabel(title);

  const actions = useExpertEventActions({
    expertId,
    appointmentId,
    rawOccurrences: [],
    title,
    type: typeLabel,
  });

  const goBack = () => {
    router.push(backHref);
    router.refresh();
  };

  const policy = rescheduleExpertPolicy(
    {
      onSubmit: async ({
        slotIds,
        proposedSlots,
        preference,
        displayZone,
        idempotencyKey,
      }) => {
        const moved = await actions.handleReschedule(
          slotIds,
          proposedSlots,
          preference,
          displayZone,
          idempotencyKey,
        );
        if (moved) goBack();
      },
    },
    { settled },
  );

  return (
    <TimePicker
      className="min-h-0 flex-1"
      policy={policy}
      subject={subject}
      isSubmitting={actions.isLoading}
      onCancel={goBack}
    />
  );
}
