"use client";

import type { AppointmentsType } from "@prisma/client";

import { useBackofficeCapability } from "@/components/dashboard/backoffice/BackofficeCapabilityProvider";
import { PersonLink } from "@/components/dashboard/backoffice/PersonLink";
import { SectionTable } from "@/components/dashboard/backoffice/users/SectionTable";
import { StatusBadge } from "@/components/dashboard/StatusBadge";
import type { ResponsiveColumn } from "@/components/ui/responsive-table";
import { bookingHref } from "@/lib/backoffice/booking-href";
import type {
  OrgBookingRow,
  OrgContractRow,
  OrgMemberRow,
} from "@/lib/backoffice/org-detail-schemas";
import {
  CONTRACT_STATUS_LABEL,
  MEMBER_ROLE_LABEL,
  MEMBER_STATUS_LABEL,
  contractAutoRenewLabel,
} from "@/lib/labels/org-labels";
import { OperatorTime } from "@/lib/time/operator-time";

import { useOrgSection } from "./useOrgSection";

const BOOKING_KIND: Record<AppointmentsType, string> = {
  CONSULTATION: "Consultation",
  MENTORSHIP: "Mentorship",
  WEBINAR: "Webinar",
  CLASS: "Class",
  TRIAL: "Trial",
  EXTRA_SESSION: "Extra session",
};

function MemberCell({ member }: Readonly<{ member: OrgMemberRow }>) {
  const { basePath, can } = useBackofficeCapability();
  return (
    <PersonLink
      person={member.user}
      basePath={basePath}
      canOpenUsers={can("users.read")}
    />
  );
}

/** The role, and the membership's state when it is anything but active. */
function RoleCell({ member }: Readonly<{ member: OrgMemberRow }>) {
  return (
    <>
      {MEMBER_ROLE_LABEL[member.role]}
      {member.status !== "ACTIVE" && (
        <span className="block text-xs text-muted-foreground">
          {MEMBER_STATUS_LABEL[member.status]}
        </span>
      )}
    </>
  );
}

const MEMBER_COLUMNS: ResponsiveColumn<OrgMemberRow>[] = [
  {
    key: "name",
    header: "Name",
    primary: true,
    cell: (member) => <MemberCell member={member} />,
  },
  {
    key: "role",
    header: "Role",
    cell: (member) => <RoleCell member={member} />,
  },
  {
    key: "joined",
    header: "Joined",
    className: "whitespace-nowrap",
    cell: (member) => <OperatorTime value={member.joinedAt} kind="date" />,
  },
];

/** The ten members who joined most recently. */
export function OrgMembersTab({ orgId }: Readonly<{ orgId: string }>) {
  const members = useOrgSection(orgId, "members");
  return (
    <SectionTable<OrgMemberRow>
      columns={MEMBER_COLUMNS}
      rows={members.data?.rows ?? []}
      getRowId={(member) => member.id}
      isLoading={members.isPending}
      isError={members.isError}
      onRetry={() => void members.refetch()}
      emptyTitle="No members"
    />
  );
}

const BOOKING_COLUMNS: ResponsiveColumn<OrgBookingRow>[] = [
  {
    key: "booking",
    header: "Booking",
    primary: true,
    cell: (booking) => (
      <span className="block min-w-0">
        <span className="block font-medium [overflow-wrap:anywhere]">
          {booking.title}
        </span>
        <span className="block text-xs font-normal text-muted-foreground">
          {BOOKING_KIND[booking.type]}
        </span>
      </span>
    ),
  },
  {
    key: "booked",
    header: "Booked",
    cell: (booking) => <OperatorTime value={booking.bookedAt} />,
  },
  {
    key: "session",
    header: "First session",
    cell: (booking) => (
      <OperatorTime value={booking.sessionAt} fallback="No session" />
    ),
  },
];

/** The ten bookings made most recently under the organisation; a row opens the booking. */
export function OrgBookingsTab({ orgId }: Readonly<{ orgId: string }>) {
  const { basePath, can } = useBackofficeCapability();
  const bookings = useOrgSection(orgId, "bookings");
  return (
    <SectionTable<OrgBookingRow>
      columns={BOOKING_COLUMNS}
      rows={bookings.data?.rows ?? []}
      getRowId={(booking) => booking.id}
      getRowHref={
        can("appointments.manage")
          ? (booking) => bookingHref(basePath, booking.id)
          : undefined
      }
      isLoading={bookings.isPending}
      isError={bookings.isError}
      onRetry={() => void bookings.refetch()}
      emptyTitle="No bookings"
    />
  );
}

const CONTRACT_COLUMNS: ResponsiveColumn<OrgContractRow>[] = [
  {
    key: "term",
    header: "Term",
    primary: true,
    cell: (contract) => (
      <span className="whitespace-nowrap font-medium">
        <OperatorTime value={contract.effectiveFrom} kind="date" /> to{" "}
        <OperatorTime
          value={contract.effectiveTo}
          kind="date"
          fallback="no end date"
        />
      </span>
    ),
  },
  {
    key: "status",
    header: "Status",
    cell: (contract) => (
      <StatusBadge
        label={CONTRACT_STATUS_LABEL[contract.status]}
        variant="dot"
      />
    ),
  },
  {
    key: "signed",
    header: "Signed",
    className: "whitespace-nowrap",
    cell: (contract) => (
      <OperatorTime
        value={contract.signedAt}
        kind="date"
        fallback="Not signed"
      />
    ),
  },
  {
    key: "terms",
    header: "Payment terms",
    cell: (contract) => `Net ${contract.paymentTermsDays}`,
  },
  {
    key: "renews",
    header: "Renews automatically",
    cell: contractAutoRenewLabel,
  },
];

/** The ten contracts created most recently. */
export function OrgContractsTab({ orgId }: Readonly<{ orgId: string }>) {
  const contracts = useOrgSection(orgId, "contracts");
  return (
    <SectionTable<OrgContractRow>
      columns={CONTRACT_COLUMNS}
      rows={contracts.data?.rows ?? []}
      getRowId={(contract) => contract.id}
      isLoading={contracts.isPending}
      isError={contracts.isError}
      onRetry={() => void contracts.refetch()}
      emptyTitle="No contracts"
    />
  );
}
