import { formatDistanceToNow } from "date-fns";
import Link from "next/link";

import { CopyId } from "@/components/dashboard/backoffice/CopyId";
import { PersonLink } from "@/components/dashboard/backoffice/PersonLink";
import { StatusBadge } from "@/components/dashboard/StatusBadge";
import { Button } from "@/components/ui/button";
import type { ResponsiveColumn } from "@/components/ui/responsive-table";
import type { RefundListItem } from "@/lib/backoffice/money-list-schemas";
import { formatPerson } from "@/lib/backoffice/person";
import { refundStatusBadge } from "@/lib/labels/session-labels";
import { OperatorTime } from "@/lib/time/operator-time";
import { formatCurrencyAmount } from "@/utils/formatting";

export interface RefundColumnsInput {
  basePath: string;
  canOpenUsers: boolean;
  canOpenCases: boolean;
}

/** Why the refund was sent, who started it, and the support case it came from. */
function ReasonCell({
  refund,
  input,
}: Readonly<{ refund: RefundListItem; input: RefundColumnsInput }>) {
  const { supportCase, requestedBy } = refund;
  return (
    <div className="space-y-1 [overflow-wrap:anywhere]">
      <p>{refund.reason || "—"}</p>
      {requestedBy && (
        <p className="text-xs text-muted-foreground">
          Started by {formatPerson(requestedBy).primary}
        </p>
      )}
      {supportCase && input.canOpenCases && (
        <Link
          href={`${input.basePath}/support/c_${supportCase.id}`}
          className="text-xs font-medium text-foreground underline underline-offset-4 hover:text-muted-foreground"
        >
          {supportCase.referenceNumber
            ? `Case ${supportCase.referenceNumber}`
            : "Open case"}
        </Link>
      )}
    </div>
  );
}

export function refundColumns(
  input: RefundColumnsInput,
): ResponsiveColumn<RefundListItem>[] {
  return [
    {
      key: "when",
      header: "When",
      primary: true,
      className: "whitespace-nowrap",
      cell: (refund) => <OperatorTime value={refund.createdAt} />,
    },
    {
      key: "payer",
      header: "Payer",
      className: "max-w-[12rem]",
      cell: (refund) => (
        <PersonLink
          person={refund.payment?.buyer}
          basePath={input.basePath}
          canOpenUsers={input.canOpenUsers}
        />
      ),
    },
    {
      key: "amount",
      header: "Amount",
      className: "whitespace-nowrap tabular-nums",
      cell: (refund) =>
        formatCurrencyAmount(refund.amountPaise, refund.currency),
    },
    {
      key: "status",
      header: "Status",
      cell: (refund) => <StatusBadge {...refundStatusBadge(refund.status)} />,
    },
    {
      // Only a refund still on its way has an age; a finished one has its date.
      key: "age",
      header: "Age",
      className: "whitespace-nowrap",
      cell: (refund) =>
        refund.status === "PENDING" ? (
          formatDistanceToNow(new Date(refund.createdAt))
        ) : (
          <span className="text-muted-foreground">—</span>
        ),
    },
    {
      key: "reason",
      header: "Reason",
      className: "max-w-[16rem] text-sm",
      cell: (refund) => <ReasonCell refund={refund} input={input} />,
    },
    {
      key: "id",
      header: "Refund id",
      cell: (refund) => <CopyId value={refund.refundId} label="refund id" />,
    },
  ];
}

export function RefundRowActions({
  refund,
  basePath,
}: Readonly<{ refund: RefundListItem; basePath: string }>) {
  if (!refund.payment) return null;
  return (
    <Button variant="ghost" size="sm" asChild>
      <Link href={`${basePath}/payments/${refund.payment.id}`}>
        Open payment
      </Link>
    </Button>
  );
}
