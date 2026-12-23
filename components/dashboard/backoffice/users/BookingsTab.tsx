"use client";

import type { AppointmentsType } from "@prisma/client";
import Link from "next/link";

import { useBackofficeCapability } from "@/components/dashboard/backoffice/BackofficeCapabilityProvider";
import { StatusBadge } from "@/components/dashboard/StatusBadge";
import { Button } from "@/components/ui/button";
import type { ResponsiveColumn } from "@/components/ui/responsive-table";
import { bookingHref } from "@/lib/backoffice/booking-href";
import { traceHref } from "@/lib/backoffice/entity-trace-types";
import type { User360Booking } from "@/lib/backoffice/user-360-schemas";
import { OperatorTime } from "@/lib/time/operator-time";
import { humanizeEnum } from "@/lib/ui/tone";
import { formatCurrencyAmount } from "@/utils/formatting";

import { SectionTable } from "./SectionTable";
import { bookingsListHref, type User360Person } from "./user-360-links";
import { useUser360Section } from "./useUser360Section";

const BOOKING_KIND: Record<AppointmentsType, string> = {
  CONSULTATION: "Consultation",
  MENTORSHIP: "Mentorship",
  WEBINAR: "Webinar",
  CLASS: "Class",
  TRIAL: "Trial",
  EXTRA_SESSION: "Extra session",
};

const NONE = <span className="text-muted-foreground">—</span>;

const COLUMNS: ResponsiveColumn<User360Booking>[] = [
  {
    key: "booking",
    header: "Booking",
    primary: true,
    cell: (b) => (
      <span className="block min-w-0">
        <span className="block font-medium [overflow-wrap:anywhere]">
          {b.title}
        </span>
        <span className="block text-xs font-normal text-muted-foreground">
          {BOOKING_KIND[b.type]}, as {humanizeEnum(b.role).toLowerCase()}
        </span>
      </span>
    ),
  },
  {
    key: "session",
    header: "First session",
    cell: (b) => <OperatorTime value={b.sessionAt} fallback="No session" />,
  },
  {
    key: "status",
    header: "Status",
    cell: (b) => <StatusBadge label={humanizeEnum(b.status)} variant="dot" />,
  },
  {
    key: "amount",
    header: "Amount",
    className: "tabular-nums",
    cell: (b) =>
      b.amountPaise !== null && b.currency
        ? formatCurrencyAmount(b.amountPaise, b.currency)
        : NONE,
  },
];

/** The table's renderer for a booking's link to its trace. */
function traceAction(basePath: string) {
  return (b: User360Booking) => (
    <Button size="sm" variant="outline" asChild>
      <Link href={traceHref(basePath, "appointment", b.appointmentId)}>
        Open in Trace
      </Link>
    </Button>
  );
}

/** The person's ten most recent bookings: title, first session, status and amount, with links to the booking and its trace. */
export function BookingsTab({
  userId,
  person,
}: Readonly<{ userId: string; person: User360Person }>) {
  const { basePath, can } = useBackofficeCapability();
  const bookings = useUser360Section(userId, "bookings");
  const canOpenBooking = can("appointments.manage");
  const canTrace = can("payments.read");
  return (
    <SectionTable<User360Booking>
      columns={COLUMNS}
      rows={bookings.data?.rows ?? []}
      getRowId={(b) => b.id}
      getRowHref={
        canOpenBooking
          ? (b) => bookingHref(basePath, b.appointmentId)
          : undefined
      }
      rowActions={canTrace ? traceAction(basePath) : undefined}
      isLoading={bookings.isPending}
      isError={bookings.isError}
      onRetry={() => void bookings.refetch()}
      emptyTitle="No bookings"
      seeAll={
        canOpenBooking
          ? {
              label: "See all in Appointments",
              href: bookingsListHref(basePath, person),
            }
          : null
      }
    />
  );
}
