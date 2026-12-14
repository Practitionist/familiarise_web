"use client";

import Link from "next/link";

import { useBackofficeCapability } from "@/components/dashboard/backoffice/BackofficeCapabilityProvider";
import { StatusBadge } from "@/components/dashboard/StatusBadge";
import { Button } from "@/components/ui/button";
import type { ResponsiveColumn } from "@/components/ui/responsive-table";
import { traceHref } from "@/lib/backoffice/entity-trace-types";
import type { User360Payment } from "@/lib/backoffice/user-360-schemas";
import { gatewayLabel } from "@/lib/labels/money-labels";
import { paymentStatusBadge } from "@/lib/labels/session-labels";
import { SETTLEMENT_CURRENCY } from "@/lib/payments/settlement-currency";
import { OperatorTime } from "@/lib/time/operator-time";
import { formatCurrencyAmount } from "@/utils/formatting";

import { SectionTable } from "./SectionTable";
import { paymentsListHref, type User360Person } from "./user-360-links";
import { useUser360Section } from "./useUser360Section";

const COLUMNS: ResponsiveColumn<User360Payment>[] = [
  {
    key: "amount",
    header: "Amount",
    primary: true,
    cell: (p) => formatCurrencyAmount(p.amountPaise, SETTLEMENT_CURRENCY),
  },
  {
    key: "status",
    header: "Status",
    cell: (p) => <StatusBadge {...paymentStatusBadge(p.paymentStatus)} />,
  },
  {
    key: "gateway",
    header: "Gateway",
    cell: (p) => gatewayLabel(p.paymentGateway),
  },
  {
    key: "when",
    header: "Date",
    cell: (p) => <OperatorTime value={p.createdAt} />,
  },
];

/** The table's renderer for a payment's link to its trace. */
function traceAction(basePath: string) {
  return (p: User360Payment) => (
    <Button size="sm" variant="outline" asChild>
      <Link href={traceHref(basePath, "payment", p.id)}>Open in Trace</Link>
    </Button>
  );
}

/** The person's ten most recent payments; a row opens the payment. */
export function PaymentsTab({
  userId,
  person,
}: Readonly<{ userId: string; person: User360Person }>) {
  const { basePath, can } = useBackofficeCapability();
  const payments = useUser360Section(userId, "payments");
  const canOpenPayments = can("payments.read");
  return (
    <SectionTable<User360Payment>
      columns={COLUMNS}
      rows={payments.data?.rows ?? []}
      getRowId={(p) => p.id}
      getRowHref={
        canOpenPayments ? (p) => `${basePath}/payments/${p.id}` : undefined
      }
      rowActions={canOpenPayments ? traceAction(basePath) : undefined}
      isLoading={payments.isPending}
      isError={payments.isError}
      onRetry={() => void payments.refetch()}
      emptyTitle="No payments"
      seeAll={
        canOpenPayments
          ? {
              label: "See all in Payments",
              href: paymentsListHref(basePath, person),
            }
          : null
      }
    />
  );
}
