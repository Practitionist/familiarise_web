import { CopyId } from "@/components/dashboard/backoffice/CopyId";
import { PersonLink } from "@/components/dashboard/backoffice/PersonLink";
import { StatusBadge } from "@/components/dashboard/StatusBadge";
import type { ResponsiveColumn } from "@/components/ui/responsive-table";
import {
  disputeDeadline,
  disputeStateBadge,
} from "@/lib/backoffice/dispute-states";
import type { DisputeListItem } from "@/lib/backoffice/money-list-schemas";
import { disputeReasonText } from "@/lib/labels/money-labels";
import { OperatorTime } from "@/lib/time/operator-time";
import { cn } from "@/utils/tailwind";
import { formatCurrencyAmount } from "@/utils/formatting";
import type { DisputeStatus } from "@prisma/client";

/**
 * How long is left to respond, with the date under it; a dash once nothing is
 * due. Two days or fewer, or overdue, reads in the destructive tone.
 */
export function DisputeDaysLeft({
  dispute,
  now,
}: Readonly<{
  dispute: { status: DisputeStatus; dueBy: string | null };
  now: number;
}>) {
  const deadline = disputeDeadline(dispute, now);
  if (!deadline) return <span className="text-muted-foreground">—</span>;
  return (
    <span className="block whitespace-nowrap">
      <span
        className={cn(
          "block font-medium",
          deadline.urgent && "text-destructive",
        )}
      >
        {deadline.text}
      </span>
      <OperatorTime
        value={dispute.dueBy}
        className="block text-xs text-muted-foreground"
      />
    </span>
  );
}

export interface DisputeColumnsInput {
  basePath: string;
  canOpenUsers: boolean;
  /** The instant the deadlines are read against; one value for the whole table. */
  now: number;
}

export function disputeColumns({
  basePath,
  canOpenUsers,
  now,
}: DisputeColumnsInput): ResponsiveColumn<DisputeListItem>[] {
  return [
    {
      key: "daysLeft",
      header: "Days left",
      primary: true,
      cell: (dispute) => <DisputeDaysLeft dispute={dispute} now={now} />,
    },
    {
      key: "payer",
      header: "Payer",
      className: "max-w-[12rem]",
      cell: (dispute) => (
        <PersonLink
          person={dispute.payment?.buyer}
          basePath={basePath}
          canOpenUsers={canOpenUsers}
        />
      ),
    },
    {
      key: "amount",
      header: "Amount",
      className: "whitespace-nowrap tabular-nums",
      cell: (dispute) =>
        formatCurrencyAmount(dispute.amountPaise, dispute.currency),
    },
    {
      key: "reason",
      header: "Reason",
      className: "max-w-[14rem] [overflow-wrap:anywhere]",
      cell: (dispute) => disputeReasonText(dispute.reason),
    },
    {
      key: "state",
      header: "State",
      cell: (dispute) => <StatusBadge {...disputeStateBadge(dispute.status)} />,
    },
    {
      key: "opened",
      header: "Opened",
      className: "whitespace-nowrap",
      cell: (dispute) => <OperatorTime value={dispute.createdAt} kind="date" />,
    },
    {
      key: "id",
      header: "Dispute id",
      cell: (dispute) => (
        <CopyId value={dispute.disputeId} label="dispute id" />
      ),
    },
  ];
}
