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
  Lines,
  RecordLayout,
  type Line,
} from "@/components/dashboard/backoffice/record-parts";
import { More } from "@/components/dashboard/form/parts";
import { Panel } from "@/components/dashboard/Panel";
import { StatusBadge } from "@/components/dashboard/StatusBadge";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { useCaseLink, usePaymentView } from "@/hooks/usePaymentView";
import { paymentDiscountBreakdown } from "@/lib/appointments/payment-display";
import { disputeStateBadge } from "@/lib/backoffice/dispute-states";
import { traceHref } from "@/lib/backoffice/entity-trace-types";
import {
  forCase,
  paymentViewHeaders,
  type PaymentViewRequest,
} from "@/lib/backoffice/payment-view-request";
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

async function fetchPaymentDetails(
  paymentId: string,
  view: PaymentViewRequest,
): Promise<PaymentDetail> {
  const response = await fetch(`/api/admin/payments/${paymentId}`, {
    headers: paymentViewHeaders(view),
  });
  if (!response.ok) {
    throw new Error("Failed to fetch payment details");
  }
  return response.json() as Promise<PaymentDetail>;
}

/** The three ids an operator searches by, each with a copy button; the payment id opens Razorpay. */
function paymentIdItems(payment: PaymentDetail): Line[] {
  const items: Line[] = [
    [
      "Order id",
      <CopyId key="o" value={payment.paymentIntent} label="order id" />,
    ],
  ];
  if (payment.gatewayPaymentId) {
    items.push([
      "Payment id",
      <CopyId
        key="p"
        value={payment.gatewayPaymentId}
        label="payment id"
        href={razorpayPaymentUrl(payment.gatewayPaymentId) ?? undefined}
        hrefLabel="Open in Razorpay"
      />,
    ]);
  }
  items.push([
    "Record id",
    <CopyId key="r" value={payment.id} label="record id" />,
  ]);
  return items;
}

function paymentFacts(payment: PaymentDetail): Line[] {
  const discounts = paymentDiscountBreakdown({
    ...payment,
    hasDiscountCode: payment.discountCode !== null,
  });
  const money = (paise: number) =>
    formatCurrencyAmount(paise, payment.currency);
  const items: Line[] = [
    ["Amount", money(payment.amountPaise)],
    [
      "Status",
      <span key="s" className="flex flex-wrap items-center justify-end gap-2">
        <StatusBadge {...paymentStatusBadge(payment.paymentStatus)} />
        {payment.isMockPayment && <StatusBadge label="Mock" tone="neutral" />}
      </span>,
    ],
    ["Created", <OperatorTime key="c" value={payment.createdAt} />],
  ];
  if (payment.capturedAt) {
    items.push([
      "Captured",
      <OperatorTime key="cap" value={payment.capturedAt} />,
    ]);
  }
  if (payment.expiresAt) {
    items.push(["Expires", <OperatorTime key="e" value={payment.expiresAt} />]);
  }
  if (payment.discountCode) {
    items.push([
      "Discount code",
      discounts.codeDiscountPaise > 0
        ? `${payment.discountCode.code} · −${money(discounts.codeDiscountPaise)}`
        : payment.discountCode.code,
    ]);
  }
  if (discounts.welcomeDiscountPaise > 0) {
    items.push([
      "Welcome discount",
      `−${money(discounts.welcomeDiscountPaise)}`,
    ]);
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
): Line[] {
  const items: Line[] = [];
  if (payment.booking) {
    items.push([
      "Booking",
      <BookingCell key="b" booking={payment.booking} basePath={basePath} />,
    ]);
  }
  if (payment.digitalProductPurchase) {
    items.push([
      "Digital product",
      payment.digitalProductPurchase.product.title,
    ]);
  }
  items.push([
    "Payer",
    <PersonLink
      key="p"
      person={payment.user}
      basePath={basePath}
      canOpenUsers={canOpenUsers}
    />,
  ]);
  const experts = expertsOf(payment);
  if (experts.length > 0) {
    items.push([
      experts.length === 1 ? "Expert" : "Experts",
      <ul key="x" className="space-y-2">
        {experts.map((expert) => (
          <li key={expert.id}>
            <PersonLink
              person={expert}
              basePath={basePath}
              canOpenUsers={canOpenUsers}
            />
          </li>
        ))}
      </ul>,
    ]);
  }
  return items;
}

function DisputeLink({
  dispute,
  basePath,
}: Readonly<{ dispute: PaymentDetailDispute; basePath: string }>) {
  const keepCase = useCaseLink();
  const status = disputeStatusValue.safeParse(dispute.status);
  return (
    <Link
      href={keepCase(`${basePath}/disputes/${dispute.id}`)}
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

  const view = usePaymentView();
  const {
    data: payment,
    isLoading,
    error,
    refetch,
  } = useQuery({
    // Each open reads for itself, so that it is logged.
    queryKey: ["admin-payment", paymentId, view.viewId],
    queryFn: () => fetchPaymentDetails(paymentId, view),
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

  const amount = formatCurrencyAmount(payment.amountPaise, payment.currency);
  return (
    <div>
      <PageHeader
        title={`${amount} from ${payment.user.name || payment.user.email}`}
        breadcrumbs={recordCrumbs(
          "payment",
          basePath,
          payment.gatewayPaymentId ?? payment.paymentIntent,
        )}
        meta={
          <>
            <StatusBadge {...paymentStatusBadge(payment.paymentStatus)} />
            <OperatorTime value={payment.createdAt} />
          </>
        }
        actions={
          <div className="flex gap-2">
            <More
              items={[
                {
                  label: "Follow the money and events",
                  href: forCase(
                    traceHref(basePath, "payment", payment.id),
                    view.caseId,
                  ),
                },
              ]}
            />
            {canRefund && (
              <Button
                className="min-h-10 flex-1"
                onClick={() => setRefundOpen(true)}
              >
                Issue refund
              </Button>
            )}
            {refundThroughCase && (
              <Button asChild className="min-h-10 flex-1">
                <Link href={payerCasesHref}>Refund through a case</Link>
              </Button>
            )}
          </div>
        }
      />
      {refundOpen && canRefund && (
        <RefundDoorDialog
          door="issue"
          presetPaymentId={payment.id}
          openedBy={view}
          onClose={() => {
            setRefundOpen(false);
            void refetch();
          }}
        />
      )}

      <RecordLayout
        side={
          <>
            <Panel title="Who and what">
              <Lines items={peopleItems(payment, basePath, canOpenUsers)} />
            </Panel>
            <Panel title="Payment">
              <Lines items={paymentFacts(payment)} />
            </Panel>
            <Panel title="Ids">
              <Lines items={paymentIdItems(payment)} />
            </Panel>
          </>
        }
      >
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
          <Panel title="Disputes" padded>
            <div className="space-y-3">
              {payment.disputes.map((dispute) => (
                <DisputeLink
                  key={dispute.id}
                  dispute={dispute}
                  basePath={basePath}
                />
              ))}
            </div>
          </Panel>
        )}

        {payment.digitalProductPurchase && (
          <Panel title="Downloads" padded>
            <DownloadEvidence purchase={payment.digitalProductPurchase} />
          </Panel>
        )}
      </RecordLayout>
    </div>
  );
}
