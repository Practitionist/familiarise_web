"use client";

import { useMutation, useQueryClient } from "@tanstack/react-query";
import { formatDistanceToNow } from "date-fns";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { z } from "zod";

import { useBackofficeCapability } from "@/components/dashboard/backoffice/BackofficeCapabilityProvider";
import { CopyId } from "@/components/dashboard/backoffice/CopyId";
import { PageHeader } from "@/components/dashboard/PageScaffold";
import { Panel } from "@/components/dashboard/Panel";
import { RecordLayout } from "@/components/dashboard/backoffice/record-parts";
import { StatusBadge } from "@/components/dashboard/StatusBadge";
import { Button } from "@/components/ui/button";
import { useToast } from "@/hooks/use-toast";
import type { VerificationItem } from "@/lib/backoffice/people-list-schemas";
import { verificationStatus } from "@/lib/labels/backoffice-labels";
import { OperatorTime } from "@/lib/time/operator-time";

import { ApplicationDetails } from "./ApplicationDetails";
import { ApplicationDocuments } from "./ApplicationDocuments";
import {
  VERIFICATION_QUERY_KEY,
  useVerificationList,
} from "./useVerificationList";
import {
  decisionBody,
  type Decision,
  type DecisionDraft,
  type DocumentVerdict,
  type DocumentVerdicts,
} from "./verification-decision";
import { VerificationDecisionForm } from "./VerificationDecisionForm";
import { recordCrumbs } from "@/lib/dashboard/backoffice-record-crumbs";

const refusalSchema = z.object({ error: z.string() });

/** What the reviewer is told once each decision is saved. */
const DECIDED_TOAST: Record<Decision, string> = {
  APPROVED: "Application approved",
  NEEDS_INFO: "More information requested",
  REJECTED: "Application rejected",
};

/** The decisions the review route accepts from each open status; a request for more cannot be repeated. */
function openDecisions(status: VerificationItem["status"]): Decision[] {
  if (status === "PENDING") return ["APPROVED", "NEEDS_INFO", "REJECTED"];
  if (status === "NEEDS_INFO") return ["APPROVED", "REJECTED"];
  return [];
}

/** A decided application: what was decided, when, and what the applicant was told. */
function DecidedSummary({
  application,
  nextHref,
  nextLabel,
}: Readonly<{
  application: VerificationItem;
  nextHref: string;
  nextLabel: string;
}>) {
  return (
    <div className="space-y-3 p-4 text-sm sm:p-5">
      <p className="text-muted-foreground">
        {verificationStatus(application.status).label}
        {application.reviewedAt && (
          <>
            {" on "}
            <OperatorTime value={application.reviewedAt} />
          </>
        )}
        .
      </p>
      {application.rejectionReason && (
        <p className="whitespace-pre-wrap break-words text-foreground">
          Message sent: {application.rejectionReason}
        </p>
      )}
      <Button variant="outline" className="min-h-10" asChild>
        <Link href={nextHref}>{nextLabel}</Link>
      </Button>
    </div>
  );
}

/**
 * One expert application at its own URL: the documents and the decision, with
 * what the applicant says beside them. A decision moves on to the next
 * pending application of the list the reviewer came from, or back to that list.
 */
export function VerificationDecision({
  application,
}: Readonly<{ application: VerificationItem }>) {
  const router = useRouter();
  const { toast } = useToast();
  const queryClient = useQueryClient();
  const { can, basePath } = useBackofficeCapability();
  const list = useVerificationList();
  const [verdicts, setVerdicts] = useState<DocumentVerdicts>({});

  const applicant = application.expert;
  const decisions = openDecisions(application.status);

  // The next pending row after this one; else any other pending row; else the list.
  const isNext = (row: VerificationItem) =>
    row.id !== application.id && row.status === "PENDING";
  const at = list.rows.findIndex((row) => row.id === application.id);
  const nextRow =
    (at >= 0 ? list.rows.slice(at + 1).find(isNext) : undefined) ??
    list.rows.find(isNext);
  const nextHref = nextRow ? list.applicationHref(nextRow.id) : list.listHref;

  const decide = useMutation({
    mutationFn: async ({
      decision,
      draft,
    }: {
      decision: Decision;
      draft: DecisionDraft;
    }) => {
      const response = await fetch(
        `/api/admin/verification/${encodeURIComponent(application.id)}`,
        {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(decisionBody(decision, draft)),
        },
      );
      if (response.ok) return;
      const refusal = refusalSchema.safeParse(
        await response.json().catch(() => null),
      );
      throw new Error(
        refusal.success ? refusal.data.error : "Try again in a moment.",
      );
    },
    onSuccess: (_, { decision }) => {
      void queryClient.invalidateQueries({ queryKey: VERIFICATION_QUERY_KEY });
      void queryClient.invalidateQueries({
        queryKey: ["backoffice-nav-counts"],
      });
      toast({ title: DECIDED_TOAST[decision] });
      router.push(nextHref);
    },
    onError: (error) => {
      toast({
        title: "The decision was not saved",
        description: error.message,
        variant: "destructive",
      });
      // Someone else may have decided it; show the application as it now stands.
      router.refresh();
    },
  });

  const mark = (documentId: string, verdict: DocumentVerdict) =>
    setVerdicts((current) => ({ ...current, [documentId]: verdict }));

  const name = applicant.name || applicant.email;
  return (
    <div>
      <PageHeader
        title={name}
        breadcrumbs={recordCrumbs(
          "verification",
          basePath,
          name,
          list.listHref,
        )}
        meta={
          <>
            <StatusBadge {...verificationStatus(application.status)} />
            <span>
              Sent <OperatorTime value={application.submittedAt} kind="date" />,{" "}
              {formatDistanceToNow(new Date(application.submittedAt))} ago
            </span>
            <CopyId value={applicant.email} label="Email" />
            <CopyId value={application.id} label="Application ID" />
          </>
        }
        actions={
          can("users.read") ? (
            <Button asChild variant="outline" className="min-h-10">
              <Link
                href={`${basePath}/users/${encodeURIComponent(applicant.userId)}`}
              >
                Open their page
              </Link>
            </Button>
          ) : undefined
        }
      />

      <RecordLayout side={<ApplicationDetails application={application} />}>
        <ApplicationDocuments
          documents={application.documents}
          verdicts={verdicts}
          onVerdict={decisions.length > 0 ? mark : undefined}
        />
        <Panel title="Your decision">
          {decisions.length > 0 ? (
            <VerificationDecisionForm
              decisions={decisions}
              applicantName={name}
              documentCount={application.documents.length}
              verdicts={verdicts}
              pending={decide.isPending}
              skipHref={nextHref}
              afterDecision={
                nextRow
                  ? "The next pending application opens after your decision."
                  : "You go back to the list after your decision."
              }
              onDecide={(decision, draft) => decide.mutate({ decision, draft })}
            />
          ) : (
            <DecidedSummary
              application={application}
              nextHref={nextHref}
              nextLabel={
                nextRow ? "Next pending application" : "Back to experts"
              }
            />
          )}
        </Panel>
      </RecordLayout>
    </div>
  );
}
