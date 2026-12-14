import Link from "next/link";

import { PersonLink } from "@/components/dashboard/backoffice/PersonLink";
import { StatusBadge } from "@/components/dashboard/StatusBadge";
import { Button } from "@/components/ui/button";
import type { ResponsiveColumn } from "@/components/ui/responsive-table";
import { bookingHref } from "@/lib/backoffice/booking-href";
import type { MentorshipListItem } from "@/lib/backoffice/money-list-schemas";
import { subscriptionDisplayStatus } from "@/lib/labels/backoffice-labels";
import { OperatorTime } from "@/lib/time/operator-time";

export interface MentorshipColumnsInput {
  basePath: string;
  canOpenUsers: boolean;
}

export function mentorshipColumns({
  basePath,
  canOpenUsers,
}: MentorshipColumnsInput): ResponsiveColumn<MentorshipListItem>[] {
  return [
    {
      key: "learner",
      header: "Learner",
      primary: true,
      className: "max-w-[12rem]",
      cell: (mentorship) => (
        <PersonLink
          person={{
            id: mentorship.userId,
            name: mentorship.userName,
            email: mentorship.userEmail,
          }}
          basePath={basePath}
          canOpenUsers={canOpenUsers}
        />
      ),
    },
    {
      key: "expert",
      header: "Expert",
      className: "max-w-[12rem]",
      cell: (mentorship) =>
        mentorship.consultantUserId && canOpenUsers ? (
          <Link
            href={`${basePath}/users/${encodeURIComponent(mentorship.consultantUserId)}`}
            className="font-medium text-foreground underline-offset-4 hover:underline"
          >
            {mentorship.consultantName ?? "Expert"}
          </Link>
        ) : (
          (mentorship.consultantName ?? "—")
        ),
    },
    {
      key: "plan",
      header: "Plan",
      className: "max-w-[14rem] [overflow-wrap:anywhere]",
      cell: (mentorship) => mentorship.planTitle,
    },
    {
      key: "status",
      header: "Status",
      cell: (mentorship) => (
        <StatusBadge {...subscriptionDisplayStatus(mentorship.status)} />
      ),
    },
    {
      key: "ends",
      header: "Plan ends",
      className: "whitespace-nowrap",
      cell: (mentorship) => (
        <OperatorTime value={mentorship.endDate} kind="date" />
      ),
    },
    {
      key: "payment",
      header: "Latest payment",
      cell: (mentorship) => (
        <Link
          href={`${basePath}/payments/${encodeURIComponent(mentorship.paymentId)}`}
          className="font-medium text-foreground underline-offset-4 hover:underline"
        >
          Open payment
        </Link>
      ),
    },
    {
      key: "started",
      header: "Started",
      className: "whitespace-nowrap",
      cell: (mentorship) => (
        <OperatorTime value={mentorship.startDate} kind="date" />
      ),
    },
  ];
}

/** A row's actions: its booking, and the cancel for a viewer who may cancel a live mentorship. */
export function MentorshipRowActions({
  mentorship,
  basePath,
  canCancel,
  onCancel,
}: Readonly<{
  mentorship: MentorshipListItem;
  basePath: string;
  canCancel: boolean;
  onCancel: (mentorship: MentorshipListItem) => void;
}>) {
  const cancellable =
    canCancel &&
    mentorship.mentorshipId !== null &&
    mentorship.status !== "cancelled";
  return (
    <div className="flex items-center justify-end gap-1">
      {mentorship.appointmentId && (
        <Button size="sm" variant="ghost" asChild>
          <Link href={bookingHref(basePath, mentorship.appointmentId)}>
            Open booking
          </Link>
        </Button>
      )}
      {cancellable && (
        <Button size="sm" variant="ghost" onClick={() => onCancel(mentorship)}>
          Cancel mentorship
        </Button>
      )}
    </div>
  );
}
