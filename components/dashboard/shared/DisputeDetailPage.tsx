"use client";

import { useQuery } from "@tanstack/react-query";
import Link from "next/link";
import { useState } from "react";

import { useBackofficeCapability } from "@/components/dashboard/backoffice/BackofficeCapabilityProvider";
import { BookingCell } from "@/components/dashboard/backoffice/BookingCell";
import { CopyId } from "@/components/dashboard/backoffice/CopyId";
import { DisputeDaysLeft } from "@/components/dashboard/backoffice/disputes/dispute-columns";
import { DisputeEvidenceList } from "@/components/dashboard/backoffice/disputes/DisputeEvidenceList";
import { DisputeOwner } from "@/components/dashboard/backoffice/disputes/DisputeOwner";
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
import {
  readDisputeEvidence,
  type DisputeEvidenceView,
} from "@/lib/backoffice/dispute-evidence";
import { disputeStateBadge } from "@/lib/backoffice/dispute-states";
import { traceHref } from "@/lib/backoffice/entity-trace-types";
import { razorpayDisputeUrl } from "@/lib/backoffice/razorpay-links";
import { disputeReasonText } from "@/lib/labels/money-labels";
import {
  evidenceRefusal,
  isRazorpayEvidenceDraft,
} from "@/lib/payments/dispute-status";
import { OperatorTime } from "@/lib/time/operator-time";
import { humanizeEnum } from "@/lib/ui/tone";
import { formatCurrencyAmount } from "@/utils/formatting";
import type { DisputeDetails, DisputeEvidencePack } from "@/types/disputes";

import { RazorpayEvidenceForm } from "./RazorpayEvidenceForm";
import { recordCrumbs } from "@/lib/dashboard/backoffice-record-crumbs";

async function fetchDisputeDetails(
  apiEndpoint: string,
  disputeId: string,
): Promise<DisputeDetails> {
  const response = await fetch(`${apiEndpoint}/${disputeId}`);
  if (!response.ok) {
    throw new Error("Failed to fetch dispute details");
  }
  return response.json() as Promise<DisputeDetails>;
}

function disputeFacts(dispute: DisputeDetails, now: number): KeyValueItem[] {
  return [
    {
      label: "Amount",
      value: (
        <span className="text-lg font-semibold tabular-nums">
          {formatCurrencyAmount(dispute.amountPaise, dispute.currency)}
        </span>
      ),
    },
    { label: "Reason", value: disputeReasonText(dispute.reason) },
    {
      label: "Respond by",
      value: <DisputeDaysLeft dispute={dispute} now={now} />,
    },
    { label: "Opened", value: <OperatorTime value={dispute.createdAt} /> },
    {
      label: "Last updated",
      value: <OperatorTime value={dispute.updatedAt} />,
    },
    {
      label: "Charge refundable",
      value: dispute.isChargeRefundable ? "Yes" : "No",
    },
    {
      label: "Record id",
      value: <CopyId value={dispute.id} label="record id" />,
    },
  ];
}

function paymentFacts(
  payment: NonNullable<DisputeDetails["payment"]>,
  basePath: string,
  canOpenUsers: boolean,
): KeyValueItem[] {
  return [
    {
      label: "Order id",
      value: <CopyId value={payment.paymentIntent} label="order id" />,
    },
    {
      label: "Amount",
      value: formatCurrencyAmount(payment.amountPaise, payment.currency),
    },
    {
      label: "Paid with",
      value: payment.paymentMethod
        ? humanizeEnum(payment.paymentMethod)
        : "Not recorded",
    },
    {
      label: "Payer",
      value: (
        <PersonLink
          person={payment.user}
          basePath={basePath}
          canOpenUsers={canOpenUsers}
        />
      ),
    },
    {
      label: "Booking",
      value: <BookingCell booking={payment.booking} basePath={basePath} />,
    },
    { label: "Paid", value: <OperatorTime value={payment.createdAt} /> },
  ];
}

/** What the platform holds about the booking, read beside the evidence form. */
function recordFacts(
  pack: DisputeEvidencePack,
  bookingTitle: string | undefined,
): KeyValueItem[] {
  const { occurrences, attendance, supportHistory } = pack;
  const pending =
    attendance.pendingSessions > 0
      ? `, ${attendance.pendingSessions} still being read`
      : "";
  return [
    {
      label: "Booking",
      value: pack.booking
        ? (bookingTitle ?? humanizeEnum(pack.booking.appointmentType))
        : "No linked booking",
    },
    {
      label: "Sessions",
      value: `${occurrences.completedCount} of ${occurrences.total} completed`,
    },
    {
      label: "Attendance",
      value: `${attendance.presentCount} recorded${pending}`,
      hint: attendance.summary,
    },
    {
      label: "Support cases",
      value: `${supportHistory.ticketCount} (${supportHistory.openCount} open)`,
    },
  ];
}

/** The evidence card's body: what was sent, or why nothing is shown. */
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
          <p className="text-sm font-medium text-destructive">
            A draft is saved at the gateway but not sent. Send it before the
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
  return <p className="text-sm text-muted-foreground">No evidence sent yet.</p>;
}

export interface DisputeDetailPageProps {
  /** Dispute ID from URL params */
  disputeId: string;
  /** API endpoint for fetching this dispute (without trailing /id). Defaults to /api/admin/disputes */
  apiEndpoint?: string;
  /** React Query key prefix */
  queryKeyPrefix?: string;
  /** Whether the owner shows: only once a second admin exists to share disputes with. */
  showOwner?: boolean;
}

export function DisputeDetailPage({
  disputeId,
  apiEndpoint = "/api/admin/disputes",
  queryKeyPrefix = "dispute",
  showOwner = false,
}: Readonly<DisputeDetailPageProps>) {
  // Links stay in the viewer's tree; evidence is `disputes.manage`.
  const { basePath, can, viewerId } = useBackofficeCapability();
  const canManage = can("disputes.manage");
  const canOpenUsers = can("users.read");
  const [showEvidenceForm, setShowEvidenceForm] = useState(false);
  // Read once per mount, so the deadline is counted from one instant.
  const [now] = useState(() => Date.now());

  const {
    data: dispute,
    isLoading,
    error,
    refetch,
  } = useQuery({
    queryKey: [queryKeyPrefix, disputeId],
    queryFn: () => fetchDisputeDetails(apiEndpoint, disputeId),
    staleTime: 30 * 1000,
  });

  if (error && !dispute) {
    return (
      <ErrorState
        title="This dispute could not be loaded"
        onRetry={() => void refetch()}
        variant="page"
      />
    );
  }

  if (isLoading || !dispute) {
    return (
      <div className="space-y-6">
        <Skeleton className="h-8 w-64" />
        <Skeleton className="h-48 w-full" />
        <Skeleton className="h-48 w-full" />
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

  async function assign(change: "claim" | "release", reason: string) {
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
      throw new Error(
        response.status === 409
          ? "This dispute changed. Refresh it before changing the owner."
          : "Could not change the owner. Refresh and try again.",
      );
    }
    await refetch();
  }

  const razorpayUrl = razorpayDisputeUrl(dispute.disputeId);

  return (
    <div className="space-y-6">
      <PageHeader
        title="Dispute"
        breadcrumbs={recordCrumbs("dispute", basePath, dispute.disputeId)}
        meta={
          <>
            <StatusBadge {...disputeStateBadge(dispute.status)} />
            <CopyId
              value={dispute.disputeId}
              label="dispute id"
              href={razorpayUrl ?? undefined}
              hrefLabel="Open in Razorpay"
            />
            {showOwner && (
              <DisputeOwner
                ownerName={dispute.assignedTo?.name ?? null}
                hasOwner={dispute.assignedToUserId !== null}
                ownedByViewer={dispute.assignedToUserId === viewerId}
                canChange={canManage}
                onAssign={assign}
              />
            )}
          </>
        }
        actions={
          <>
            <Button variant="outline" asChild>
              <Link href={traceHref(basePath, "payment", dispute.paymentId)}>
                Open in Trace
              </Link>
            </Button>
            {canSubmitEvidence && !showEvidenceForm && (
              <Button onClick={() => setShowEvidenceForm(true)}>
                Submit evidence
              </Button>
            )}
          </>
        }
      />

      {!canManage && (
        <p className="text-sm text-muted-foreground">
          Only an admin can submit evidence.
        </p>
      )}

      <div className="grid gap-6 lg:grid-cols-2">
        <Section title="Dispute" variant="card">
          <KeyValueList items={disputeFacts(dispute, now)} />
        </Section>
        {dispute.payment && (
          <Section
            title="Payment"
            variant="card"
            actions={
              <Link
                href={`${basePath}/payments/${dispute.paymentId}`}
                className="text-sm font-medium text-foreground underline underline-offset-4 hover:text-muted-foreground"
              >
                Open payment
              </Link>
            }
          >
            <KeyValueList
              items={paymentFacts(dispute.payment, basePath, canOpenUsers)}
            />
          </Section>
        )}
      </div>

      {dispute.evidencePack && (
        <Section title="What our records show" variant="card">
          <KeyValueList
            items={recordFacts(
              dispute.evidencePack,
              dispute.payment?.booking?.title,
            )}
          />
        </Section>
      )}

      <Section title="Evidence" variant="card">
        <EvidenceBody
          dispute={dispute}
          evidence={readDisputeEvidence(dispute.evidence)}
        />
      </Section>

      {showEvidenceForm && canSubmitEvidence && (
        <RazorpayEvidenceForm
          disputeId={dispute.id}
          dueAt={dispute.dueAt}
          queryKey={[queryKeyPrefix, disputeId]}
        />
      )}
    </div>
  );
}
