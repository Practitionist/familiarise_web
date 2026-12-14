"use client";

import { useBackofficeCapability } from "@/components/dashboard/backoffice/BackofficeCapabilityProvider";
import { CopyId } from "@/components/dashboard/backoffice/CopyId";
import { PersonLink } from "@/components/dashboard/backoffice/PersonLink";
import {
  staffAppointmentTypeLabel,
  staffStatus,
} from "@/components/dashboard/shared/staff-appointment-status";
import { StatusBadge } from "@/components/dashboard/StatusBadge";
import type { ResponsiveColumn } from "@/components/ui/responsive-table";
import type { StaffAppointment } from "@/lib/data/staff-appointments-schema";
import {
  paymentStatusBadge,
  SESSION_OUTCOME_LABEL,
} from "@/lib/labels/session-labels";
import { SETTLEMENT_CURRENCY } from "@/lib/payments/settlement-currency";
import { OperatorTime } from "@/lib/time/operator-time";
import { formatCurrencyAmount } from "@/utils/formatting";

type Party = StaffAppointment["consultant"];

/** A person on the booking, linked to their account; a webinar's or class's learners are a count. */
export function BookingParty({ person }: Readonly<{ person: Party }>) {
  const { basePath, can } = useBackofficeCapability();
  if (!person) return <span className="text-muted-foreground">—</span>;
  if (!person.id) return <span>{person.name}</span>;
  return (
    <PersonLink
      person={person}
      basePath={basePath}
      canOpenUsers={can("users.read")}
    />
  );
}

function whenCell(appointment: StaffAppointment) {
  if (!appointment.scheduledAt) {
    return <span className="text-muted-foreground">No session yet</span>;
  }
  return <OperatorTime value={appointment.scheduledAt} />;
}

function titleCell(appointment: StaffAppointment) {
  return (
    <span className="block min-w-0">
      <span className="block font-medium [overflow-wrap:anywhere]">
        {appointment.title}
      </span>
      <span className="block text-xs font-normal text-muted-foreground">
        {staffAppointmentTypeLabel(appointment.type)}
      </span>
    </span>
  );
}

function statusCell(appointment: StaffAppointment) {
  return (
    <span className="flex flex-wrap gap-1">
      <StatusBadge {...staffStatus(appointment)} />
      {appointment.issueType && appointment.issueType !== "Cancelled" && (
        <StatusBadge label={appointment.issueType} tone="warning" />
      )}
    </span>
  );
}

/** What was charged and where that payment stands; "Free" for a booking priced at zero. */
export function bookingAmount(appointment: StaffAppointment): string {
  if (appointment.free) return "Free";
  const { payment } = appointment;
  if (!payment) return "Not paid";
  return formatCurrencyAmount(payment.amountPaise, SETTLEMENT_CURRENCY);
}

function amountCell(appointment: StaffAppointment) {
  const { payment } = appointment;
  return (
    <>
      {bookingAmount(appointment)}
      {payment && !appointment.free && (
        <span className="block text-xs text-muted-foreground">
          {paymentStatusBadge(payment.status).label}
        </span>
      )}
    </>
  );
}

/** The shown session's outcome; a booking with a session waiting on ops says so first. */
export function bookingOutcome(appointment: StaffAppointment): string {
  if (appointment.parkedSessions > 0) return "Needs decision";
  return appointment.outcome ? SESSION_OUTCOME_LABEL[appointment.outcome] : "—";
}

export const APPOINTMENT_COLUMNS: ResponsiveColumn<StaffAppointment>[] = [
  {
    key: "when",
    header: "When",
    sortable: true,
    className: "whitespace-nowrap",
    cell: whenCell,
  },
  { key: "title", header: "Title", primary: true, cell: titleCell },
  {
    key: "expert",
    header: "Expert",
    cell: (appointment) => <BookingParty person={appointment.consultant} />,
  },
  {
    key: "learner",
    header: "Learner",
    cell: (appointment) => <BookingParty person={appointment.consultee} />,
  },
  { key: "status", header: "Status", cell: statusCell },
  {
    key: "amount",
    header: "Amount",
    className: "whitespace-nowrap tabular-nums",
    cell: amountCell,
  },
  { key: "outcome", header: "Outcome", cell: bookingOutcome },
  {
    key: "id",
    header: "Booking ID",
    cell: (appointment) => <CopyId value={appointment.id} label="Booking ID" />,
  },
];
