import { CopyId } from "@/components/dashboard/backoffice/CopyId";
import { PersonLink } from "@/components/dashboard/backoffice/PersonLink";
import { StatusBadge } from "@/components/dashboard/StatusBadge";
import type { ResponsiveColumn } from "@/components/ui/responsive-table";
import type { PayoutListItem } from "@/lib/backoffice/money-list-schemas";
import { payoutMethodLabel } from "@/lib/labels/money-labels";
import { payoutStatusBadge } from "@/lib/labels/session-labels";
import { OperatorTime, OperatorTimeStack } from "@/lib/time/operator-time";
import { formatCurrencyAmount } from "@/utils/formatting";

export interface PayoutColumnsInput {
  basePath: string;
  canOpenUsers: boolean;
}

const DAY_MS = 24 * 60 * 60 * 1000;
// Inside five days of an MSME pay-by date the row is flagged.
const PAY_BY_URGENT_DAYS = 5;
const NOT_SENT = new Set<PayoutListItem["status"]>([
  "PENDING",
  "APPROVED",
  "PROCESSING",
]);

const NONE = <span className="text-muted-foreground">—</span>;

/** A paid payout's time is when it was paid; any other payout's, when it was created. Date over time keeps the column narrow. */
function WhenCell({ payout }: Readonly<{ payout: PayoutListItem }>) {
  const paidAt = payout.status === "COMPLETED" ? payout.processedAt : null;
  return (
    <div>
      <OperatorTimeStack value={paidAt ?? payout.createdAt} />
      <p className="text-xs text-muted-foreground">
        {paidAt ? "Paid" : "Created"}
      </p>
    </div>
  );
}

function AmountCell({ payout }: Readonly<{ payout: PayoutListItem }>) {
  const earnings = payout.earningsCount === 1 ? "earning" : "earnings";
  return (
    <div>
      <p className="font-medium tabular-nums">
        {formatCurrencyAmount(payout.amountPaise, payout.currency)}
      </p>
      <p className="text-xs text-muted-foreground">
        {payout.earningsCount} {earnings} · {payoutMethodLabel(payout.method)}
      </p>
    </div>
  );
}

function payByNote(daysLeft: number): string {
  return daysLeft < 0 ? "overdue" : `${daysLeft}d left`;
}

/** The MSME statutory pay-by date of a payout not yet paid. */
function PayBy({ date }: Readonly<{ date: string }>) {
  const daysLeft = Math.ceil((new Date(date).getTime() - Date.now()) / DAY_MS);
  const urgent = daysLeft < PAY_BY_URGENT_DAYS;
  return (
    <p
      className={
        urgent
          ? "text-xs font-semibold text-destructive"
          : "text-xs text-muted-foreground"
      }
    >
      Pay by <OperatorTime value={date} kind="date" />
      {urgent ? ` (${payByNote(daysLeft)})` : ""}
    </p>
  );
}

function StatusCell({ payout }: Readonly<{ payout: PayoutListItem }>) {
  return (
    <div className="flex flex-col items-start gap-1">
      <div className="flex flex-wrap gap-1">
        <StatusBadge {...payoutStatusBadge(payout.status)} />
        {payout.isInstant && <StatusBadge label="Instant" tone="neutral" />}
      </div>
      {payout.mustPayByAt && NOT_SENT.has(payout.status) && (
        <PayBy date={payout.mustPayByAt} />
      )}
    </div>
  );
}

export function payoutColumns({
  basePath,
  canOpenUsers,
}: PayoutColumnsInput): ResponsiveColumn<PayoutListItem>[] {
  return [
    {
      key: "when",
      header: "When",
      className: "whitespace-nowrap",
      cell: (payout) => <WhenCell payout={payout} />,
    },
    {
      key: "expert",
      header: "Expert",
      primary: true,
      className: "max-w-[14rem]",
      cell: (payout) => (
        <PersonLink
          person={{
            id: payout.consultantUserId,
            name: payout.consultantName,
            email: payout.consultantEmail,
          }}
          basePath={basePath}
          canOpenUsers={canOpenUsers}
        />
      ),
    },
    {
      key: "amount",
      header: "Amount",
      className: "whitespace-nowrap",
      cell: (payout) => <AmountCell payout={payout} />,
    },
    {
      key: "status",
      header: "Status",
      cell: (payout) => <StatusCell payout={payout} />,
    },
    {
      // The reason as the payout row stores it: the gateway's or the operator's own words.
      key: "failure",
      header: "Failure reason",
      className: "max-w-[16rem] text-sm [overflow-wrap:anywhere]",
      cell: (payout) => payout.failureReason ?? NONE,
    },
    {
      key: "utr",
      header: "Bank reference",
      cell: (payout) =>
        payout.gatewayUtr ? (
          <CopyId value={payout.gatewayUtr} label="bank reference" />
        ) : (
          NONE
        ),
    },
    {
      // Capped so the row's actions stay on screen: the id shows its start, and its title and copy button carry all of it.
      key: "id",
      header: "Payout id",
      className: "max-w-[8rem]",
      cell: (payout) => <CopyId value={payout.id} label="payout id" />,
    },
  ];
}
