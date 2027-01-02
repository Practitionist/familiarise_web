"use client";

import { useQuery } from "@tanstack/react-query";
import Link from "next/link";
import { useState } from "react";

import { useBackofficeCapability } from "@/components/dashboard/backoffice/BackofficeCapabilityProvider";
import { CopyId } from "@/components/dashboard/backoffice/CopyId";
import { DisputeEvidenceList } from "@/components/dashboard/backoffice/disputes/DisputeEvidenceList";
import { AdminOnly } from "@/components/dashboard/backoffice/money/money-parts";
import {
  Lines,
  RecordLayout,
  type Line,
} from "@/components/dashboard/backoffice/record-parts";
import { ConfirmDialog } from "@/components/dashboard/ConfirmDialog";
import { ErrorState } from "@/components/dashboard/ErrorState";
import { PageHeader } from "@/components/dashboard/PageScaffold";
import { Panel, PanelLink } from "@/components/dashboard/Panel";
import { PanelRowsSkeleton } from "@/components/dashboard/PanelRowsSkeleton";
import { StatusBadge } from "@/components/dashboard/StatusBadge";
import { Button } from "@/components/ui/button";
import { usePaymentView } from "@/hooks/usePaymentView";
import {
  readDisputeEvidence,
  type DisputeEvidenceView,
} from "@/lib/backoffice/dispute-evidence";
import { disputeReceiptText } from "@/lib/backoffice/dispute-receipt";
import {
  disputeDeadline,
  disputeStateBadge,
  disputeStateOf,
} from "@/lib/backoffice/dispute-states";
import { traceHref } from "@/lib/backoffice/entity-trace-types";
import { bookingHref } from "@/lib/backoffice/booking-href";
import {
  forCase,
  paymentViewHeaders,
  type PaymentViewRequest,
} from "@/lib/backoffice/payment-view-request";
import { razorpayDisputeUrl } from "@/lib/backoffice/razorpay-links";
import { recordCrumbs } from "@/lib/dashboard/backoffice-record-crumbs";
import { disputeReasonText } from "@/lib/labels/money-labels";
import { SESSION_TYPE_LABEL } from "@/lib/labels/org-labels";
import {
  evidenceRefusal,
  isRazorpayEvidenceDraft,
} from "@/lib/payments/dispute-status";
import { OperatorTime } from "@/lib/time/operator-time";
import { humanizeEnum } from "@/lib/ui/tone";
import type { DisputeDetails, DisputeEvidencePack } from "@/types/disputes";
import { formatCurrencyAmountDroppingZeroFraction } from "@/utils/formatting";

import { RazorpayEvidenceForm } from "./RazorpayEvidenceForm";

async function fetchDisputeDetails(
  apiEndpoint: string,
  disputeId: string,
  view: PaymentViewRequest,
): Promise<DisputeDetails> {
  const response = await fetch(`${apiEndpoint}/${disputeId}`, {
    headers: paymentViewHeaders(view),
  });
  if (!response.ok) {
    throw new Error("Failed to fetch dispute details");
  }
  return response.json() as Promise<DisputeDetails>;
}

/** The payment they dispute, what it was for and what losing costs. */
function paymentLines(
  dispute: DisputeDetails,
  payment: NonNullable<DisputeDetails["payment"]>,
  basePath: string,
  caseId: string | null,
): (Line | false)[] {
  const { booking, user } = payment;
  const state = disputeStateOf(dispute.status);
  return [
    [
      "Paid",
      formatCurrencyAmountDroppingZeroFraction(
        payment.amountPaise,
        payment.currency,
      ),
      <OperatorTime key="at" value={payment.createdAt} kind="date" />,
    ],
    [
      "By",
      <Link
        key="user"
        href={forCase(
          `${basePath}/users/${encodeURIComponent(user.id)}`,
          caseId,
        )}
        className="font-medium underline underline-offset-4"
      >
        {user.name ?? "Removed user"}
      </Link>,
      user.email,
    ],
    [
      "For",
      booking ? (
        <Link
          key="booking"
          href={bookingHref(basePath, booking.id)}
          className="font-medium underline underline-offset-4"
        >
          {booking.title}
        </Link>
      ) : (
        "No booking"
      ),
      booking ? SESSION_TYPE_LABEL[booking.type] : undefined,
    ],
    [
      "Paid with",
      payment.paymentMethod
        ? humanizeEnum(payment.paymentMethod)
        : "Not recorded",
    ],
    [
      "Order id",
      <CopyId key="order" value={payment.paymentIntent} label="order id" />,
    ],
    (state === "needs_response" || state === "under_review") && [
      "If we lose",
      `The bank takes back up to ${formatCurrencyAmountDroppingZeroFraction(dispute.amountPaise, dispute.currency)}, and the expert’s share of it comes off their pay`,
    ],
  ];
}

const IF_LOST: Record<NonNullable<DisputeDetails["receipt"]>["kind"], string> =
  {
    WALLET_TOP_UP:
      "Their wallet pays it first, except credit we gave them. They owe us the rest, and their new bookings wait until it’s paid.",
    INVOICE:
      "The invoice is due again, and their new bookings wait until it’s paid.",
    HELD_PAYMENT:
      "The money we hold goes back through the bank, so there is nothing left to refund.",
  };

/** What the disputed money was, when no booking's payment carries it, and what the dispute does to its organisation. */
function receiptLines(
  dispute: DisputeDetails,
  receipt: NonNullable<DisputeDetails["receipt"]>,
  basePath: string,
): (Line | false)[] {
  const inr = (paise: number) =>
    formatCurrencyAmountDroppingZeroFraction(paise, dispute.currency);
  const { organization, gatewayPaymentId } = receipt;
  const state = disputeStateOf(dispute.status);
  const open = state === "needs_response" || state === "under_review";
  return [
    ["For", disputeReceiptText(receipt)],
    [
      "By",
      organization ? (
        <Link
          key="organisation"
          href={`${basePath}/organizations/${encodeURIComponent(organization.id)}`}
          className="font-medium underline underline-offset-4"
        >
          {organization.name}
        </Link>
      ) : (
        "Not named"
      ),
    ],
    gatewayPaymentId !== null && [
      "Payment id",
      <CopyId key="payment" value={gatewayPaymentId} label="payment id" />,
    ],
    dispute.walletHeldPaise > 0 && [
      "On hold in their wallet",
      inr(dispute.walletHeldPaise),
    ],
    dispute.walletOwedPaise > 0 && [
      "They still owe",
      inr(dispute.walletOwedPaise),
      "Money they add to their wallet pays it first. A bank transfer is recorded on their page",
    ],
    open && ["If we lose", IF_LOST[receipt.kind]],
  ];
}

const FEE_STAGE: Record<DisputeDetails["fees"][number]["phase"], string> = {
  PRE_ARBITRATION: "Second round",
  ARBITRATION: "Final round",
};

function feePayer(fee: DisputeDetails["fees"][number]): string {
  if (fee.reversedAt) return "The bank gave it back";
  if (!fee.paidBy) return "We pay it";
  return fee.paidByOrganisation
    ? `${fee.paidBy} pays it, because its expert missed or cut short a session`
    : `${fee.paidBy} pays it, because they missed or cut short a session`;
}

/** Each fee the bank charged past the first round, and who pays it. */
function feeLines(dispute: DisputeDetails): Line[] {
  return dispute.fees.map((fee) => [
    `${FEE_STAGE[fee.phase]} fee`,
    formatCurrencyAmountDroppingZeroFraction(fee.amountPaise, dispute.currency),
    feePayer(fee),
  ]);
}

/** What the platform holds about the booking, read beside the evidence form. */
function recordLines(
  pack: DisputeEvidencePack,
  bookingTitle: string | undefined,
): Line[] {
  const { occurrences, attendance, supportHistory } = pack;
  const pending =
    attendance.pendingSessions > 0
      ? `, ${attendance.pendingSessions} still being read`
      : "";
  const caseNoun = supportHistory.ticketCount === 1 ? "case" : "cases";
  return [
    [
      "Booking",
      pack.booking
        ? (bookingTitle ?? humanizeEnum(pack.booking.appointmentType))
        : "No linked booking",
    ],
    ["Sessions held", `${occurrences.completedCount} of ${occurrences.total}`],
    [
      "People who joined",
      `${attendance.presentCount} recorded${pending}`,
      attendance.summary,
    ],
    [
      "Asked us for help",
      supportHistory.ticketCount === 0
        ? "Never"
        : `${supportHistory.ticketCount} ${caseNoun}, ${supportHistory.openCount} open`,
    ],
  ];
}

/** The evidence panel's body: what was sent, or why nothing is shown. */
function EvidenceBody({
  dispute,
  evidence,
}: Readonly<{
  dispute: DisputeDetails;
  evidence: DisputeEvidenceView | null;
}>) {
  if (evidence) {
    return (
      <div className="space-y-3">
        {isRazorpayEvidenceDraft(dispute) && (
          <p className="text-sm font-medium text-rose-700">
            A draft is saved with Razorpay but not sent. Send it before the
            deadline.
          </p>
        )}
        <DisputeEvidenceList evidence={evidence} currency={dispute.currency} />
      </div>
    );
  }
  if (dispute.evidenceSubmittedAt) {
    // Evidence is withheld from viewers without disputes.manage; its submission is not.
    return (
      <p className="text-sm text-muted-foreground">
        Evidence was sent on{" "}
        <OperatorTime value={dispute.evidenceSubmittedAt} />. Only an admin can
        read it.
      </p>
    );
  }
  return <p className="text-sm text-muted-foreground">Nothing yet.</p>;
}

type OwnerChange = "claim" | "release";

/** Who answers the bank for this dispute; either change asks why and refuses a dispute that moved on. */
function OwnerDialog({
  change,
  onAssign,
  onClose,
}: Readonly<{
  change: OwnerChange;
  onAssign: (change: OwnerChange, reason: string) => Promise<void>;
  onClose: () => void;
}>) {
  const claim = change === "claim";
  return (
    <ConfirmDialog
      open
      onOpenChange={(open) => !open && onClose()}
      title={claim ? "Take this dispute?" : "Let go of this dispute?"}
      description={
        claim
          ? "Your name shows on it, so nobody else answers the bank."
          : "Nobody has it after this. The deadline stays the same."
      }
      confirmLabel={claim ? "Take it" : "Let go of it"}
      requireReason={{}}
      onConfirm={({ reason }) => onAssign(change, reason ?? "")}
    />
  );
}

export interface DisputeDetailPageProps {
  /** Dispute ID from URL params */
  disputeId: string;
  /** API endpoint for fetching this dispute (without trailing /id). Defaults to /api/admin/disputes */
  apiEndpoint?: string;
  /** React Query key prefix */
  queryKeyPrefix?: string;
}

/** One dispute: what they told their bank, what our records show, and the evidence we send. */
export function DisputeDetailPage({
  disputeId,
  apiEndpoint = "/api/admin/disputes",
  queryKeyPrefix = "dispute",
}: Readonly<DisputeDetailPageProps>) {
  // Links stay in the viewer's tree; evidence is `disputes.manage`.
  const { basePath, can, viewerId } = useBackofficeCapability();
  const canManage = can("disputes.manage");
  const [showEvidenceForm, setShowEvidenceForm] = useState(false);
  const [changingOwner, setChangingOwner] = useState<OwnerChange | null>(null);
  // Read once per mount, so the deadline is counted from one instant.
  const [now] = useState(() => Date.now());

  const view = usePaymentView();
  const {
    data: dispute,
    error,
    refetch,
  } = useQuery({
    // Each open reads for itself, so that it is logged.
    queryKey: [queryKeyPrefix, disputeId, view.viewId],
    queryFn: () => fetchDisputeDetails(apiEndpoint, disputeId, view),
    staleTime: 30 * 1000,
  });

  if (!dispute) {
    return error ? (
      <ErrorState
        title="This dispute could not be loaded"
        onRetry={() => void refetch()}
        variant="page"
      />
    ) : (
      <div className="space-y-6">
        <PageHeader title="Dispute" />
        <PanelRowsSkeleton />
        <PanelRowsSkeleton />
      </div>
    );
  }

  // The evidence form's own rule: Razorpay, open, and before its deadline.
  const canSubmitEvidence =
    canManage &&
    evidenceRefusal(
      {
        status: dispute.status,
        paymentGateway: dispute.paymentGateway,
        dueAt: dispute.dueAt ? new Date(dispute.dueAt) : null,
      },
      now,
    ) === null;

  async function assign(change: OwnerChange, reason: string) {
    if (!dispute) return;
    const response = await fetch(`${apiEndpoint}/${disputeId}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        assignedToUserId: change === "claim" ? viewerId : null,
        expectedUpdatedAt: dispute.updatedAt,
        reason,
      }),
    });
    if (!response.ok) {
      void refetch();
      throw new Error(
        response.status === 409
          ? "This dispute changed while you were reading it. Check it and try again."
          : "That didn’t go through. Try again in a moment.",
      );
    }
    await refetch();
  }

  const amount = formatCurrencyAmountDroppingZeroFraction(
    dispute.amountPaise,
    dispute.currency,
  );
  const { receipt } = dispute;
  const payer = receipt
    ? (receipt.organization?.name ?? "A payment we hold")
    : (dispute.payment?.user.name ?? "Removed user");
  const deadline = disputeDeadline(dispute, now);
  const mine = dispute.assignedToUserId === viewerId;
  const owner = dispute.assignedTo?.name ?? "a colleague";
  let ownerText = "Nobody has it";
  if (dispute.assignedToUserId) ownerText = mine ? "With you" : `With ${owner}`;

  return (
    <>
      <PageHeader
        title={`${payer}, ${amount}`}
        breadcrumbs={recordCrumbs("dispute", basePath, payer)}
        meta={
          <>
            <StatusBadge {...disputeStateBadge(dispute.status)} />
            {deadline && (
              <span
                className={
                  deadline.urgent ? "font-semibold text-rose-700" : undefined
                }
              >
                {deadline.text}, by <OperatorTime value={dispute.dueAt} />
              </span>
            )}
            <span>{ownerText}</span>
            <CopyId
              value={dispute.disputeId}
              label="dispute id"
              href={razorpayDisputeUrl(dispute.disputeId) ?? undefined}
              hrefLabel="Open in Razorpay"
            />
          </>
        }
        actions={
          canManage && (
            <>
              {!mine && (
                <Button
                  variant="outline"
                  className="min-h-10"
                  onClick={() => setChangingOwner("claim")}
                >
                  Take it
                </Button>
              )}
              {dispute.assignedToUserId && (
                <Button
                  variant="outline"
                  className="min-h-10"
                  onClick={() => setChangingOwner("release")}
                >
                  Let go of it
                </Button>
              )}
              {canSubmitEvidence && (
                <Button
                  className="min-h-10"
                  onClick={() => setShowEvidenceForm(true)}
                >
                  Send evidence
                </Button>
              )}
            </>
          )
        }
      />
      <RecordLayout
        side={
          <Panel
            title="The payment"
            action={
              dispute.paymentId && (
                <PanelLink
                  href={forCase(
                    `${basePath}/payments/${dispute.paymentId}`,
                    view.caseId,
                  )}
                >
                  Open
                </PanelLink>
              )
            }
          >
            {receipt ? (
              <Lines items={receiptLines(dispute, receipt, basePath)} />
            ) : dispute.payment ? (
              <Lines
                items={paymentLines(
                  dispute,
                  dispute.payment,
                  basePath,
                  view.caseId,
                )}
              />
            ) : (
              <p className="px-4 py-4 text-sm text-muted-foreground sm:px-5">
                The payment’s record is gone.
              </p>
            )}
            {dispute.paymentId && (
              <div className="border-t border-border px-4 sm:px-5">
                <PanelLink
                  href={forCase(
                    traceHref(basePath, "payment", dispute.paymentId),
                    view.caseId,
                  )}
                >
                  Follow the money
                </PanelLink>
              </div>
            )}
          </Panel>
        }
      >
        <Panel title="What they told their bank">
          <Lines
            items={[
              ["Reason", disputeReasonText(dispute.reason)],
              [
                "Opened",
                <OperatorTime key="opened" value={dispute.createdAt} />,
              ],
              [
                "Last change",
                <OperatorTime key="updated" value={dispute.updatedAt} />,
              ],
              [
                "Can we still refund it ourselves?",
                dispute.isChargeRefundable ? "Yes" : "No",
              ],
            ]}
          />
        </Panel>
        {dispute.fees.length > 0 && (
          <Panel title="What the bank charged us">
            <Lines items={feeLines(dispute)} />
          </Panel>
        )}
        {dispute.evidencePack && !receipt && (
          <Panel title="What our records show">
            <Lines
              items={recordLines(
                dispute.evidencePack,
                dispute.payment?.booking?.title,
              )}
            />
          </Panel>
        )}
        <Panel title="Evidence">
          <div className="p-4 sm:p-5">
            <EvidenceBody
              dispute={dispute}
              evidence={readDisputeEvidence(dispute.evidence)}
            />
          </div>
          {!canManage && (
            <AdminOnly>Only an admin can send evidence to the bank.</AdminOnly>
          )}
        </Panel>
      </RecordLayout>
      {changingOwner && (
        <OwnerDialog
          change={changingOwner}
          onAssign={assign}
          onClose={() => setChangingOwner(null)}
        />
      )}
      {showEvidenceForm && canSubmitEvidence && (
        <RazorpayEvidenceForm
          disputeId={dispute.id}
          payer={payer}
          amountPaise={dispute.amountPaise}
          dueAt={dispute.dueAt}
          queryKey={[queryKeyPrefix, disputeId]}
          onClose={() => setShowEvidenceForm(false)}
        />
      )}
    </>
  );
}
