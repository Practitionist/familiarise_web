import { BookingCell } from "@/components/dashboard/backoffice/BookingCell";
import { CopyId } from "@/components/dashboard/backoffice/CopyId";
import { PersonLink } from "@/components/dashboard/backoffice/PersonLink";
import { StatusBadge } from "@/components/dashboard/StatusBadge";
import type { ResponsiveColumn } from "@/components/ui/responsive-table";
import type {
  PaymentListItem,
  RefundedMarker,
} from "@/lib/backoffice/money-list-schemas";
import { paymentStatusBadge } from "@/lib/labels/session-labels";
import { OperatorTime } from "@/lib/time/operator-time";
import { formatCurrencyAmount } from "@/utils/formatting";

export interface PaymentColumnsInput {
  basePath: string;
  canOpenUsers: boolean;
}

const REFUNDED_LABEL: Record<RefundedMarker, string> = {
  PART: "Part refunded",
  FULL: "Refunded",
};

/** What the payment was for: its booking, else the digital product sold. */
function WhatCell({
  payment,
  basePath,
}: Readonly<{ payment: PaymentListItem; basePath: string }>) {
  if (payment.booking || !payment.productTitle) {
    return <BookingCell booking={payment.booking} basePath={basePath} />;
  }
  return (
    <div className="min-w-0">
      <p className="text-sm font-medium text-foreground [overflow-wrap:anywhere]">
        {payment.productTitle}
      </p>
      <p className="text-xs text-muted-foreground">Digital product</p>
    </div>
  );
}

function StatusCell({ payment }: Readonly<{ payment: PaymentListItem }>) {
  return (
    <div className="flex flex-col items-start gap-1">
      <StatusBadge {...paymentStatusBadge(payment.paymentStatus)} />
      {payment.isMockPayment && <StatusBadge label="Mock" tone="neutral" />}
    </div>
  );
}

function RefundedCell({ payment }: Readonly<{ payment: PaymentListItem }>) {
  if (!payment.refunded && !payment.disputed) {
    return <span className="text-muted-foreground">—</span>;
  }
  return (
    <div className="flex flex-col items-start gap-1">
      {payment.refunded && (
        <StatusBadge label={REFUNDED_LABEL[payment.refunded]} tone="neutral" />
      )}
      {payment.disputed && <StatusBadge label="Disputed" tone="critical" />}
    </div>
  );
}

/** The gateway's payment id; a payment the gateway never captured has only its order id. */
function IdCell({ payment }: Readonly<{ payment: PaymentListItem }>) {
  return payment.gatewayPaymentId ? (
    <CopyId value={payment.gatewayPaymentId} label="payment id" />
  ) : (
    <CopyId value={payment.paymentIntent} label="order id" />
  );
}

export function paymentColumns({
  basePath,
  canOpenUsers,
}: PaymentColumnsInput): ResponsiveColumn<PaymentListItem>[] {
  return [
    {
      key: "when",
      header: "When",
      primary: true,
      className: "whitespace-nowrap",
      cell: (payment) => <OperatorTime value={payment.createdAt} />,
    },
    {
      key: "payer",
      header: "Payer",
      className: "max-w-[12rem]",
      cell: (payment) => (
        <PersonLink
          person={payment.buyer}
          basePath={basePath}
          canOpenUsers={canOpenUsers}
        />
      ),
    },
    {
      key: "what",
      header: "What",
      className: "max-w-[14rem]",
      cell: (payment) => <WhatCell payment={payment} basePath={basePath} />,
    },
    {
      key: "amount",
      header: "Amount",
      className: "whitespace-nowrap tabular-nums",
      cell: (payment) =>
        formatCurrencyAmount(payment.amountPaise, payment.currency),
    },
    {
      key: "status",
      header: "Status",
      cell: (payment) => <StatusCell payment={payment} />,
    },
    {
      key: "refunded",
      header: "Refunded",
      cell: (payment) => <RefundedCell payment={payment} />,
    },
    {
      key: "id",
      header: "Payment id",
      cell: (payment) => <IdCell payment={payment} />,
    },
  ];
}
