"use client";

import { useState } from "react";
import Link from "next/link";
import { useParams } from "next/navigation";
import { useQueryClient } from "@tanstack/react-query";
import { Button } from "components/ui/button";
import {
  ResponsiveModal,
  ResponsiveModalContent,
  ResponsiveModalHeader,
  ResponsiveModalTitle,
} from "@/components/ui/responsive-modal";
import { useToast } from "components/ui/use-toast";
import ExpertVerificationForm from "@/components/verification/ExpertVerificationForm";
import { FileText, Loader2, RefreshCw } from "lucide-react";
import type { ExpertVerificationStatus } from "@prisma/client";
import {
  isPersistedDocument,
  type UploadedDocument,
} from "@/components/verification/VerificationDocumentUpload";
import type { TExpertProfile } from "types/expert";
import { Panel, PanelRow, PanelRows } from "@/components/dashboard/Panel";
import { StatusBadge } from "@/components/dashboard/StatusBadge";
import type { Tone } from "@/lib/ui/tone";
import { expertSettingsQueryKey } from "../settings";
import { useVerificationStatus } from "@/hooks/useVerificationStatus";
import { useSession } from "@/lib/auth-client";
import {
  VERIFICATION_DOCUMENT_ISSUE_FIX,
  VERIFICATION_DOCUMENT_ISSUE_LABEL,
} from "@/lib/labels/verification-labels";

/** The uploader's row; "uploaded" is the only state that carries an id worth sending. */
type VerificationDocument = Pick<UploadedDocument, "status"> & { id?: string };

interface VerificationSubmitData {
  verificationLinkedinUrl?: string;
  verificationNotes?: string;
  verificationDocuments?: VerificationDocument[];
}

// One entry per status: what the panel says first.
const STATUS_COPY: Record<
  ExpertVerificationStatus,
  { title: string; description: string; tone: Tone; badge: string }
> = {
  VERIFIED: {
    badge: "Verified",
    tone: "success",
    title: "Your profile is verified",
    description:
      "Great job! Your profile has been verified. You are now visible in the expert directory and can accept bookings.",
  },
  PENDING_VERIFICATION: {
    badge: "Verification required",
    tone: "warning",
    title: "Verification required",
    description:
      "Action is needed on your profile. Please review any feedback below, make necessary updates, and submit for verification.",
  },
  UNDER_REVIEW: {
    badge: "Under review",
    tone: "info",
    title: "Verification under review",
    description:
      "Hold tight! Our team is currently reviewing your profile details and documents. This typically takes 1-2 business days.",
  },
  REJECTED: {
    badge: "Not approved",
    tone: "critical",
    title: "Verification not approved",
    description:
      "Your profile verification was not approved. Please review the feedback below, update your profile as needed, and resubmit for review.",
  },
};

/** One document's own standing, from the reviewer's mark. */
function documentState(
  isValid: boolean | null,
  underReview: boolean,
): { label: string; tone: Tone } {
  if (isValid === true) return { label: "Accepted", tone: "success" };
  if (isValid === false) return { label: "Needs attention", tone: "warning" };
  return underReview
    ? { label: "Under review", tone: "info" }
    : { label: "Not reviewed", tone: "neutral" };
}

/**
 * Verification tab of the expert settings page. Consumes the shared
 * ["verification-status"] query (same one the dashboard layout's banner /
 * REJECTED gate reads) so the two surfaces can never disagree, and owns the
 * resubmission modal flow.
 */
export function VerificationSection({
  expert,
}: Readonly<{ expert: TExpertProfile }>) {
  const { toast } = useToast();
  const { data: session } = useSession();
  const { expertId } = useParams<{ expertId: string }>();
  const queryClient = useQueryClient();
  const status = expert.verificationStatus as ExpertVerificationStatus;
  // The endpoint reads the SIGNED-IN user's verification record, so fetch
  // only when the viewer owns this profile (an admin/staff viewing someone
  // else's settings would get their own, mismatched record) — same gating
  // as the dashboard layout's banner.
  const viewerUserId = session?.user?.id;
  const isOwnProfile = !!viewerUserId && viewerUserId === expert.userId;
  const { data: verification, isLoading: isLoadingVerification } =
    useVerificationStatus(viewerUserId, !!status && isOwnProfile);
  const [isModalOpen, setIsModalOpen] = useState(false);
  const [isResubmitting, setIsResubmitting] = useState(false);

  const latest = verification?.latestRequest ?? null;
  const documents = latest?.documentFeedback ?? [];

  const handleVerificationSubmit = async (data: VerificationSubmitData) => {
    setIsResubmitting(true);
    try {
      // "uploaded" is the uploader's settled state (uploading | uploaded |
      // error); the filter used to test "completed", which never occurs, so a
      // re-filed request carried no documents (wizard UI audit, 2026-09-18).
      const documentIds =
        data.verificationDocuments
          ?.filter(isPersistedDocument)
          .map((doc) => doc.id) || [];

      const payload = {
        linkedinUrl: data.verificationLinkedinUrl,
        notes: data.verificationNotes,
        documentIds,
      };

      const res = await fetch("/api/verification/submit", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });

      const result = await res.json();

      if (!res.ok) {
        throw new Error(result.error || "Failed to submit verification");
      }

      toast({
        title: "Verification Submitted",
        description: "Your profile has been submitted for review successfully.",
      });

      setIsModalOpen(false);

      // The page, the dashboard's gate and banner, and the reviewer feedback
      // each hold their own read of the standing.
      await Promise.all(
        [
          expertSettingsQueryKey(expertId),
          ["expert-data", expertId],
          ["verification-status", viewerUserId],
        ].map((queryKey) => queryClient.invalidateQueries({ queryKey })),
      );
    } catch (error) {
      console.error("Error submitting verification:", error);
      toast({
        title: "Submission Failed",
        description:
          error instanceof Error
            ? error.message
            : "Failed to submit verification",
        variant: "destructive",
      });
    } finally {
      setIsResubmitting(false);
    }
  };

  if (!status) return null;

  const copy = STATUS_COPY[status];
  const isActionable =
    status === "REJECTED" || status === "PENDING_VERIFICATION";
  const submitLabel =
    status === "REJECTED"
      ? "Resubmit for verification"
      : "Submit for verification";
  const settingsHref = `/dashboard/expert/${expertId}/settings`;

  return (
    <div className="space-y-6">
      <Panel padded>
        <StatusBadge label={copy.badge} tone={copy.tone} withDot />
        <h2 className="mt-3 font-semibold text-foreground">{copy.title}</h2>
        <p className="mt-1 max-w-2xl text-sm text-muted-foreground">
          {copy.description}
        </p>

        {isLoadingVerification && (
          <output className="mt-4 flex items-center gap-2 text-sm text-muted-foreground">
            <Loader2 className="h-4 w-4 animate-spin" aria-hidden />
            Loading feedback...
          </output>
        )}
        {latest?.rejectionReason && (
          <div className="mt-4 rounded-lg bg-muted p-3 text-sm">
            <p className="font-medium">
              {status === "REJECTED"
                ? "Reason for rejection:"
                : "Changes requested:"}
            </p>
            <p className="mt-1">{latest.rejectionReason}</p>
          </div>
        )}
        {latest?.feedbackDetails && (
          <div className="mt-3 rounded-lg bg-muted p-3 text-sm">
            <p className="font-medium">Additional feedback from reviewer:</p>
            <p className="mt-1 whitespace-pre-wrap">{latest.feedbackDetails}</p>
          </div>
        )}

        {isActionable && (
          <>
            <p className="mt-4 text-sm">
              Make sure your profile is up to date before you send it:{" "}
              <Link
                href={`${settingsHref}/profile`}
                className="font-medium underline underline-offset-4"
              >
                Update your profile
              </Link>
              {" or "}
              <Link
                href={`${settingsHref}/experience`}
                className="font-medium underline underline-offset-4"
              >
                add experience and education
              </Link>
              .
            </p>
            <Button
              type="button"
              onClick={() => setIsModalOpen(true)}
              disabled={isResubmitting}
              className="mt-4 h-10 gap-2"
            >
              {isResubmitting ? (
                <Loader2 className="h-4 w-4 animate-spin" aria-hidden />
              ) : (
                <RefreshCw className="h-4 w-4" aria-hidden />
              )}
              {submitLabel}
            </Button>
          </>
        )}
      </Panel>

      {documents.length > 0 && (
        <Panel title="Documents you sent" count={documents.length}>
          <PanelRows>
            {documents.map((doc) => (
              <PanelRow
                key={doc.documentId}
                title={doc.originalName || doc.fileName}
                leading={
                  <FileText
                    className="h-4 w-4 text-muted-foreground"
                    aria-hidden
                  />
                }
                detail={
                  (doc.issue || doc.staffFeedback) && (
                    <>
                      {doc.issue && (
                        <p>
                          {VERIFICATION_DOCUMENT_ISSUE_LABEL[doc.issue]}.{" "}
                          {VERIFICATION_DOCUMENT_ISSUE_FIX[doc.issue]}
                        </p>
                      )}
                      {doc.staffFeedback && <p>{doc.staffFeedback}</p>}
                    </>
                  )
                }
                status={
                  <StatusBadge
                    {...documentState(doc.isValid, status === "UNDER_REVIEW")}
                    withDot
                  />
                }
              />
            ))}
          </PanelRows>
        </Panel>
      )}

      {/* Verification Resubmission Modal */}
      <ResponsiveModal open={isModalOpen} onOpenChange={setIsModalOpen}>
        <ResponsiveModalContent className="max-w-2xl max-h-[90dvh] overflow-hidden flex flex-col">
          <ResponsiveModalHeader className="shrink-0">
            <ResponsiveModalTitle>Verification Details</ResponsiveModalTitle>
          </ResponsiveModalHeader>
          <div className="mt-4 min-h-0 flex-1 overflow-y-auto px-1">
            <ExpertVerificationForm
              onNext={handleVerificationSubmit}
              onBack={() => setIsModalOpen(false)}
              initialData={{
                verificationLinkedinUrl: expert.user.linkedinUrl || "",
                verificationNotes: latest?.rejectionReason
                  ? `Regarding your feedback: `
                  : "",
                // Note: We can't easily pre-fill documents as UploadedDocument
                // type differs from the Prisma model, but the user can upload
                // new ones.
              }}
            />
          </div>
        </ResponsiveModalContent>
      </ResponsiveModal>
    </div>
  );
}
