"use client";

import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { useCallback } from "react";

import { useBackofficeCapability } from "@/components/dashboard/backoffice/BackofficeCapabilityProvider";
import { CopyId } from "@/components/dashboard/backoffice/CopyId";
import { BookingOpsPanel } from "@/components/dashboard/backoffice/money/BookingOpsPanel";
import { PageHeader } from "@/components/dashboard/PageScaffold";
import { KeyValueList, Section } from "@/components/dashboard/Section";
import { AppointmentTimeline } from "@/components/dashboard/shared/AppointmentTimeline";
import {
  staffAppointmentTypeLabel,
  staffStatus,
  staffStatusLine,
} from "@/components/dashboard/shared/staff-appointment-status";
import { StatusBadge } from "@/components/dashboard/StatusBadge";
import { Button } from "@/components/ui/button";
import { traceHref } from "@/lib/backoffice/entity-trace-types";
import type { StaffAppointment } from "@/lib/data/staff-appointments-schema";
import { OperatorTime } from "@/lib/time/operator-time";

import { BookingParty } from "./appointment-columns";
import { classSeriesHref } from "./series-href";
import { recordCrumbs } from "@/lib/dashboard/backoffice-record-crumbs";

interface HeaderLink {
  label: string;
  href: string;
}

/** The records a booking links to, each only for a viewer who may open it. */
function useBookingLinks(booking: StaffAppointment): HeaderLink[] {
  const { basePath, can } = useBackofficeCapability();
  const links: HeaderLink[] = [];
  const canOpenUsers = can("users.read");
  if (canOpenUsers && booking.consultee?.id) {
    links.push({
      label: "Open learner",
      href: `${basePath}/users/${encodeURIComponent(booking.consultee.id)}`,
    });
  }
  if (canOpenUsers && booking.consultant?.id) {
    links.push({
      label: "Open expert",
      href: `${basePath}/users/${encodeURIComponent(booking.consultant.id)}`,
    });
  }
  if (can("payments.read")) {
    if (booking.payment) {
      links.push({
        label: "Open payment",
        href: `${basePath}/payments/${encodeURIComponent(booking.payment.id)}`,
      });
    }
    links.push({
      label: "Open in Trace",
      href: traceHref(basePath, "appointment", booking.id),
    });
  }
  if (booking.seriesId && can("classSeries.support")) {
    links.push({
      label: "Open class series",
      href: classSeriesHref(basePath, booking.seriesId),
    });
  }
  return links;
}

/**
 * One booking at its own URL: what it is and who is on it, its sessions with
 * their outcome, its payment, its documents and its history. Every action on
 * it runs from here.
 */
export function BookingPage({
  booking,
}: Readonly<{ booking: StaffAppointment }>) {
  const router = useRouter();
  const { basePath } = useBackofficeCapability();
  // The list's own params ride on this URL, so Back returns to the same view.
  const carried = useSearchParams().toString();
  const listQuery = carried ? `?${carried}` : "";
  const links = useBookingLinks(booking);
  const refresh = useCallback(() => router.refresh(), [router]);
  const statusLine = staffStatusLine(booking);

  return (
    <div className="space-y-6">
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
        actions={links.map((link) => (
          <Button key={link.label} variant="outline" size="sm" asChild>
            <Link href={link.href}>{link.label}</Link>
          </Button>
        ))}
      />
      <Section variant="card">
        <KeyValueList
          items={[
            {
              label: "Expert",
              value: <BookingParty person={booking.consultant} />,
            },
            {
              label: "Learner",
              value: <BookingParty person={booking.consultee} />,
            },
          ]}
        />
      </Section>
      <BookingOpsPanel appointmentId={booking.id} onChanged={refresh} />
      <AppointmentTimeline appointmentId={booking.id} />
    </div>
  );
}
