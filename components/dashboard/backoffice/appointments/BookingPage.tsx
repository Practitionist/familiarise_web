"use client";

import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { useCallback } from "react";

import { useBackofficeCapability } from "@/components/dashboard/backoffice/BackofficeCapabilityProvider";
import { CopyId } from "@/components/dashboard/backoffice/CopyId";
import { BookingOpsPanel } from "@/components/dashboard/backoffice/money/BookingOpsPanel";
import {
  Lines,
  RecordLayout,
} from "@/components/dashboard/backoffice/record-parts";
import { More } from "@/components/dashboard/form/parts";
import { PageHeader } from "@/components/dashboard/PageScaffold";
import { Panel } from "@/components/dashboard/Panel";
import { AppointmentTimeline } from "@/components/dashboard/shared/AppointmentTimeline";
import {
  staffAppointmentTypeLabel,
  staffStatus,
  staffStatusLine,
} from "@/components/dashboard/shared/staff-appointment-status";
import { StatusBadge } from "@/components/dashboard/StatusBadge";
import { traceHref } from "@/lib/backoffice/entity-trace-types";
import type { StaffAppointment } from "@/lib/data/staff-appointments-schema";
import { OperatorTime } from "@/lib/time/operator-time";

import { BookingParty } from "./appointment-columns";
import { classSeriesHref } from "./series-href";
import { recordCrumbs } from "@/lib/dashboard/backoffice-record-crumbs";

/** The records a booking links to, each only for a viewer who may open it. */
function useBookingMenu(booking: StaffAppointment) {
  const { basePath, can } = useBackofficeCapability();
  const menu: { label: string; href: string }[] = [];
  const canPay = can("payments.read");
  if (canPay) {
    if (booking.payment) {
      menu.push({
        label: "Open payment",
        href: `${basePath}/payments/${encodeURIComponent(booking.payment.id)}`,
      });
    }
    menu.push({
      label: "Follow the money and events",
      href: traceHref(basePath, "appointment", booking.id),
    });
  }
  if (booking.seriesId && can("classSeries.support")) {
    menu.push({
      label: "All sessions of this class",
      href: classSeriesHref(basePath, booking.seriesId),
    });
  }
  return menu;
}

/**
 * One booking at its own URL: its sessions with their outcome, its payment,
 * files and history, with who is on it beside them. Every action on it runs
 * from here.
 */
export function BookingPage({
  booking,
}: Readonly<{ booking: StaffAppointment }>) {
  const router = useRouter();
  const { basePath } = useBackofficeCapability();
  // The list's own params ride on this URL, so Back returns to the same view.
  const carried = useSearchParams().toString();
  const listQuery = carried ? `?${carried}` : "";
  const menu = useBookingMenu(booking);
  const refresh = useCallback(() => router.refresh(), [router]);
  const statusLine = staffStatusLine(booking);

  return (
    <div>
      <PageHeader
        breadcrumbs={recordCrumbs(
          "booking",
          basePath,
          booking.title,
          `${basePath}/appointments${listQuery}`,
        )}
        title={booking.title}
        description={statusLine || undefined}
        meta={
          <>
            <StatusBadge {...staffStatus(booking)} />
            {booking.removed && <StatusBadge label="Removed" tone="warning" />}
            <span>{staffAppointmentTypeLabel(booking.type)}</span>
            <span>
              {booking.scheduledAt ? (
                <OperatorTime value={booking.scheduledAt} />
              ) : (
                "No session yet"
              )}
            </span>
            <CopyId value={booking.id} label="Booking ID" />
          </>
        }
        actions={
          menu.length > 0 ? (
            <div className="flex justify-end">
              <More items={menu} />
            </div>
          ) : undefined
        }
      />
      <RecordLayout
        side={
          <Panel title="Who">
            <Lines
              items={[
                ["Expert", <BookingParty key="e" person={booking.expert} />],
                ["Learner", <BookingParty key="l" person={booking.learner} />],
              ]}
            />
          </Panel>
        }
      >
        <BookingOpsPanel appointmentId={booking.id} onChanged={refresh} />
        <AppointmentTimeline appointmentId={booking.id} />
      </RecordLayout>
    </div>
  );
}
