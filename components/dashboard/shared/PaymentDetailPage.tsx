"use client";

import { useQuery } from "@tanstack/react-query";
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { useState } from "react";

import { useBackofficeCapability } from "@/components/dashboard/backoffice/BackofficeCapabilityProvider";
import { BookingCell } from "@/components/dashboard/backoffice/BookingCell";
import { CopyId } from "@/components/dashboard/backoffice/CopyId";
import { DownloadEvidence } from "@/components/dashboard/backoffice/money/DownloadEvidence";
import { RefundDoorDialog } from "@/components/dashboard/backoffice/money/RefundDoorDialog";
import { MoneyTrail } from "@/components/dashboard/backoffice/payments/MoneyTrail";
import { PersonLink } from "@/components/dashboard/backoffice/PersonLink";
import { ErrorState } from "@/components/dashboard/ErrorState";
import { PageHeader } from "@/components/dashboard/PageScaffold";
import {
  KeyValueList,
  Section,
  type KeyValueItem,
} from "@/components/dashboard/Section";
import { StatusBadge } from "@/components/dashboard/StatusBadge";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { paymentDiscountBreakdown } from "@/lib/appointments/payment-display";
import { disputeStateBadge } from "@/lib/backoffice/dispute-states";
import { traceHref } from "@/lib/backoffice/entity-trace-types";
import { razorpayPaymentUrl } from "@/lib/backoffice/razorpay-links";
import { disputeReasonText } from "@/lib/labels/money-labels";
import { paymentStatusBadge } from "@/lib/labels/session-labels";
import { OperatorTime } from "@/lib/time/operator-time";
import { formatCurrencyAmount } from "@/utils/formatting";
import { DisputeStatus } from "@prisma/client";
import type { PaymentDetail, PaymentDetailDispute } from "@/types/payments";
import { z } from "zod";
import { recordCrumbs } from "@/lib/dashboard/backoffice-record-crumbs";

/**
 * Dispute states with a verdict behind them. Anything else is still in
 * motion, and the gateway can advance it at any moment.
 */
const TERMINAL_DISPUTE_STATUSES = new Set([
  "WON",
  "LOST",
  "CHARGE_REFUNDED",
  "CLOSED",
  "WARNING_CLOSED",
]);

const disputeStatusValue = z.nativeEnum(DisputeStatus);

async function fetchPaymentDetails(paymentId: string): Promise<PaymentDetail> {
  const response = await fetch(`/api/admin/payments/${paymentId}`);
  if (!response.ok) {
    throw new Error("Failed to fetch payment details");
  }
  return response.json() as Promise<PaymentDetail>;
}

/** The three ids an operator searches by, each with a copy button; the payment id opens Razorpay. */
function paymentIdItems(payment: PaymentDetail): KeyValueItem[] {
  const items: KeyValueItem[] = [
    {
      label: "Order id",
      value: <CopyId value={payment.paymentIntent} label="order id" />,
    },
  ];
  if (payment.gatewayPaymentId) {
    items.push({
      label: "Payment id",
      value: (
        <CopyId
          value={payment.gatewayPaymentId}
          label="payment id"
          href={razorpayPaymentUrl(payment.gatewayPaymentId) ?? undefined}
          hrefLabel="Open in Razorpay"
        />
      ),
    });
  }
  items.push({
    label: "Record id",
    value: <CopyId value={payment.id} label="record id" />,
  });
  return items;
}

function paymentFacts(payment: PaymentDetail): KeyValueItem[] {
  const discounts = paymentDiscountBreakdown({
    ...payment,
    hasDiscountCode: payment.discountCode !== null,
  });
  const money = (paise: number) =>
    formatCurrencyAmount(paise, payment.currency);
  const items: KeyValueItem[] = [
    {
      label: "Amount",
      value: (
        <span className="text-lg font-semibold tabular-nums">
          {money(payment.amountPaise)}
        </span>
      ),
    },
    {
      label: "Status",
      value: (
        <span className="flex flex-wrap items-center gap-2">
          <StatusBadge {...paymentStatusBadge(payment.paymentStatus)} />
          {payment.isMockPayment && <StatusBadge label="Mock" tone="neutral" />}
        </span>
      ),
    },
    { label: "Created", value: <OperatorTime value={payment.createdAt} /> },
  ];
  if (payment.capturedAt) {
    items.push({
      label: "Captured",
      value: <OperatorTime value={payment.capturedAt} />,
    });
  }
  if (payment.expiresAt) {
    items.push({
      label: "Expires",
      value: <OperatorTime value={payment.expiresAt} />,
    });
  }
  if (payment.discountCode) {
    items.push({
      label: "Discount code",
      value:
        discounts.codeDiscountPaise > 0
          ? `${payment.discountCode.code} · −${money(discounts.codeDiscountPaise)}`
          : payment.discountCode.code,
    });
  }
  if (discounts.welcomeDiscountPaise > 0) {
    items.push({
      label: "Welcome discount",
      value: `−${money(discounts.welcomeDiscountPaise)}`,
    });
  }
  return items;
}

/** Each expert paid from this payment, once. */
function expertsOf(payment: PaymentDetail) {
  const seen = new Map<string, { id: string; name: string | null }>();
  for (const earning of payment.earnings ?? []) {
    seen.set(earning.expert.id, earning.expert);
  }
  return [...seen.values()];
}

function peopleItems(
  payment: PaymentDetail,
  basePath: string,
  canOpenUsers: boolean,
): KeyValueItem[] {
  const items: KeyValueItem[] = [];
  if (payment.booking) {
    items.push({
      label: "Booking",
      value: <BookingCell booking={payment.booking} basePath={basePath} />,
    });
  }
  if (payment.digitalProductPurchase) {
    items.push({
      label: "Digital product",
      value: payment.digitalProductPurchase.product.title,
    });
  }
  items.push({
    label: "Payer",
    value: (
      <PersonLink
        person={payment.user}
        basePath={basePath}
        canOpenUsers={canOpenUsers}
      />
    ),
  });
  const experts = expertsOf(payment);
  if (experts.length > 0) {
    items.push({
      label: experts.length === 1 ? "Expert" : "Experts",
      value: (
        <ul className="space-y-2">
          {experts.map((expert) => (
            <li key={expert.id}>
              <PersonLink
                person={expert}
                basePath={basePath}
                canOpenUsers={canOpenUsers}
              />
            </li>
          ))}
        </ul>
      ),
    });
  }
  return items;
}

function DisputeLink({
  dispute,
  basePath,
}: Readonly<{ dispute: PaymentDetailDispute; basePath: string }>) {
  const status = disputeStatusValue.safeParse(dispute.status);
  return (
    <Link
      href={`${basePath}/disputes/${dispute.id}`}
      className="flex items-start justify-between gap-3 rounded-lg border border-border p-4 transition-colors hover:bg-muted"
    >
      <span className="min-w-0">
        <span className="block font-medium text-foreground">
          {formatCurrencyAmount(dispute.amountPaise, dispute.currency)}
        </span>
        <span className="block text-sm text-muted-foreground">
          {disputeReasonText(dispute.reason)}
        </span>
        <OperatorTime
          value={dispute.createdAt}
          className="mt-1 block text-xs text-muted-foreground"
        />
      </span>
      {status.success && <StatusBadge {...disputeStateBadge(status.data)} />}
    </Link>
  );
}

export interface PaymentDetailPageProps {
  paymentId: string;
}

export function PaymentDetailPage({
  paymentId,
}: Readonly<PaymentDetailPageProps>) {
  const { basePath, can } = useBackofficeCapability();
  // A support case's "Issue refund" lands here as `?refund=1`; the dialog
  // still needs `refunds.manage` and a captured payment below.
  const searchParams = useSearchParams();
  const [refundOpen, setRefundOpen] = useState(
    searchParams.get("refund") === "1",
  );

  const {
    data: payment,
    isLoading,
    error,
    refetch,
  } = useQuery({
    queryKey: ["admin-payment", paymentId],
    queryFn: () => fetchPaymentDetails(paymentId),
    staleTime: 30 * 1000,
    // A live dispute moves on the gateway's clock while the operator decides
    // whether to refund, so the page polls until every dispute has a verdict.
    refetchInterval: (query) =>
      query.state.data?.disputes?.some(
        (dispute) => !TERMINAL_DISPUTE_STATUSES.has(dispute.status),
      )
        ? 15 * 1000
        : false,
  });

  if (error && !payment) {
    return (
      <ErrorState
        title="This payment could not be loaded"
        onRetry={() => void refetch()}
        variant="page"
      />
    );
  }

  if (isLoading || !payment) {
    return (
      <div className="space-y-6">
        <Skeleton className="h-8 w-64" />
        <Skeleton className="h-48 w-full" />
        <Skeleton className="h-48 w-full" />
      </div>
    );
  }

  const captured = payment.paymentStatus === "SUCCEEDED";
  const canRefund = can("refunds.manage") && captured;
  // A staff refund is sent from a support case, within the staff limits.
  const refundThroughCase =
    !can("refunds.manage") && can("supportRefunds.executeBounded") && captured;
  const payerCasesHref = `${basePath}/support?view=all&q=${encodeURIComponent(payment.user.email)}`;
  const canOpenUsers = can("users.read");

  return (
    <div className="space-y-6">
      <PageHeader
        title="Payment"
        breadcrumbs={recordCrumbs(
          "payment",
          basePath,
          payment.gatewayPaymentId ?? payment.paymentIntent,
        )}
        actions={
          <>
            <Button variant="outline" asChild>
              <Link href={traceHref(basePath, "payment", payment.id)}>
                Open in Trace
              </Link>
            </Button>
            {canRefund && (
              <Button variant="outline" onClick={() => setRefundOpen(true)}>
                Issue refund
              </Button>
            )}
            {refundThroughCase && (
              <Button variant="outline" asChild>
                <Link href={payerCasesHref}>Refund through a case</Link>
              </Button>
            )}
          </>
        }
      />
      {refundOpen && canRefund && (
        <RefundDoorDialog
          door="issue"
          presetPaymentId={payment.id}
          onClose={() => {
            setRefundOpen(false);
            void refetch();
          }}
        />
      )}

      <div className="grid grid-cols-1 gap-6 lg:grid-cols-2">
        <div className="space-y-6">
          <Section title="Payment" variant="card">
            <KeyValueList items={paymentFacts(payment)} />
          </Section>
          <Section title="Ids" variant="card">
            <KeyValueList items={paymentIdItems(payment)} />
          </Section>
        </div>
        <div className="space-y-6">
          <Section title="Who and what" variant="card">
            <KeyValueList
              items={peopleItems(payment, basePath, canOpenUsers)}
            />
          </Section>
          {payment.digitalProductPurchase && (
            <Section title="Downloads" variant="card">
              <DownloadEvidence purchase={payment.digitalProductPurchase} />
            </Section>
          )}
        </div>
      </div>

      <MoneyTrail
        payment={payment}
        captured={captured}
        links={{
          basePath,
          canOpenUsers,
          canOpenEarnings: can("payouts.manage"),
          canOpenPayouts: can("payouts.read"),
          canOpenRefunds: can("refunds.read"),
        }}
      />

      {payment.disputes.length > 0 && (
        <Section title="Disputes" variant="card">
          <div className="space-y-3">
            {payment.disputes.map((dispute) => (
              <DisputeLink
                key={dispute.id}
                dispute={dispute}
                basePath={basePath}
              />
            ))}
          </div>
        </Section>
      )}
    </div>
  );
}
