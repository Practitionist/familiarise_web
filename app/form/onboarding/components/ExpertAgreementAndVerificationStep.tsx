"use client";

import * as Sentry from "@sentry/nextjs";
import { FieldError } from "@/components/ui/field-error";
import { scrollToFirstErrorSoon } from "@/lib/forms/scroll-to-first-error";
import {
  isLinkedinProfileUrl,
  LINKEDIN_PROFILE_URL_HINT,
} from "@/schemas/user";
import React, { useState, useCallback, useEffect } from "react";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { Loader2 } from "lucide-react";
import {
  AREA,
  FIELD,
  LABEL,
  MUTED,
  Panel,
  STEP_BUTTON,
  StepActions,
} from "@/components/onboarding/parts";
import { cn } from "@/utils/tailwind";
import {
  VerificationDocumentUpload,
  isPersistedDocument,
  type UploadedDocument,
} from "@/components/verification/VerificationDocumentUpload";
import { uploadVerificationDocument } from "@/lib/verification/upload-client";
import { Alert, AlertDescription } from "@/components/ui/alert";
import TermsAndPrivacyAgreement from "./TermsAndPrivacyAgreement";
import {
  MAX_VERIFICATION_DOCUMENTS,
  type OnboardingFormData,
} from "@/utils/onboarding";
import { IndiaOnlyPayoutNotice } from "@/components/payouts/IndiaOnlyPayoutNotice";

interface ExpertAgreementAndVerificationStepProps {
  onNext: (data: Partial<OnboardingFormData>) => void;
  onBack: () => void;
  /** Field-level autosave: unsubmitted edits on this step. */
  onDraftChange?: (partial: Record<string, unknown>) => void;
  formData: Partial<OnboardingFormData>;
}

export default function ExpertAgreementAndVerificationStep({
  onNext,
  onBack,
  onDraftChange,
  formData,
}: ExpertAgreementAndVerificationStepProps) {
  // Agreement state
  const [termsChecked, setTermsChecked] = useState(
    formData.termsAccepted || false,
  );
  const [privacyChecked, setPrivacyChecked] = useState(
    formData.privacyAccepted || false,
  );
  const [marketingChecked, setMarketingChecked] = useState(
    formData.marketingConsent || false,
  );

  // Verification state
  const [linkedinUrl, setLinkedinUrl] = useState(
    // Pre-filled from step 0's LinkedIn field so nobody types the same URL
    // twice; both land on User.linkedinUrl server-side (wizard UI audit).
    formData.verificationLinkedinUrl || formData.linkedinUrl || "",
  );
  const [notes, setNotes] = useState(formData.verificationNotes || "");
  const [documents, setDocuments] = useState<UploadedDocument[]>(
    // Schema uses z.array(z.any()) for verification documents; cast to concrete type
    (formData.verificationDocuments as UploadedDocument[]) || [],
  );
  const [isUploading, setIsUploading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const validateLinkedIn = (url: string) => !url || isLinkedinProfileUrl(url);

  useEffect(() => {
    onDraftChange?.({
      termsAccepted: termsChecked,
      privacyAccepted: privacyChecked,
      marketingConsent: marketingChecked,
      verificationLinkedinUrl: linkedinUrl,
      verificationNotes: notes,
      verificationDocuments: documents.filter(isPersistedDocument),
    });
  }, [
    onDraftChange,
    termsChecked,
    privacyChecked,
    marketingChecked,
    linkedinUrl,
    notes,
    documents,
  ]);

  const handleUpload = useCallback(
    async (
      file: File,
      onProgress: (percent: number) => void,
    ): Promise<UploadedDocument> => {
      setIsUploading(true);
      setError(null);
      try {
        // An onboarding upload: the profile may not exist yet.
        return await uploadVerificationDocument(file, {
          onboarding: true,
          onProgress,
        });
      } finally {
        setIsUploading(false);
      }
    },
    [],
  );

  const handleRemove = useCallback(async (documentId: string) => {
    try {
      await fetch(`/api/verification/documents?id=${documentId}`, {
        method: "DELETE",
      });
    } catch (error) {
      Sentry.captureException(
        error instanceof Error ? error : new Error(String(error)),
        { tags: { subsystem: "client" } },
      );
      console.error("Failed to delete verification document:", error);
    }
  }, []);

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);

    // Validate agreement
    if (!termsChecked || !privacyChecked) {
      setError("You must accept both terms and privacy policy to continue.");
      scrollToFirstErrorSoon();
      return;
    }

    // Validate LinkedIn URL if provided
    if (linkedinUrl && !validateLinkedIn(linkedinUrl)) {
      setError(LINKEDIN_PROFILE_URL_HINT);
      scrollToFirstErrorSoon();
      return;
    }

    // LinkedIn and documents are OPTIONAL at submission (#onboarding-ux):
    // verification itself is asynchronous anyway, so blocking onboarding on it
    // only adds drop-off. A deferred expert lands on the dashboard with
    // PENDING_VERIFICATION and finishes from Settings → Verification; the
    // server enforces the same policy via shouldSubmitVerification().
    // Format validation above still guards whatever was entered.

    // Merge all data and submit
    const finalData = {
      ...formData,
      termsAccepted: true,
      privacyAccepted: true,
      marketingConsent: marketingChecked,
      verificationLinkedinUrl: linkedinUrl,
      verificationNotes: notes,
      verificationDocuments: documents.filter(isPersistedDocument),
    };

    onNext(finalData);
  };

  const hasInProgressUploads = documents.some((d) => d.status === "uploading");

  const listedNeed = "Needed before we can list you.";
  const linkedinError = linkedinUrl && !validateLinkedIn(linkedinUrl);
  const uploading = isUploading || hasInProgressUploads;

  return (
    <form onSubmit={handleSubmit} className="space-y-5">
      {/* Payout eligibility comes before verification deliberately: a
          expert who cannot receive INR into an Indian account should learn
          that here, not after building a profile and earning money. */}
      <IndiaOnlyPayoutNotice />

      <Panel
        title="Show us who you are"
        sub="Our team checks every expert before the profile is listed. You can do this now, or later in Settings."
      >
        <div className="space-y-6">
          <div className="max-w-2xl space-y-2">
            <Label htmlFor="linkedinUrl" className={LABEL}>
              LinkedIn profile
            </Label>
            <Input
              id="linkedinUrl"
              type="url"
              placeholder="https://linkedin.com/in/yourname"
              value={linkedinUrl}
              onChange={(e) => setLinkedinUrl(e.target.value)}
              className={cn(FIELD, linkedinError && "border-red-600")}
            />
            <p className={cn("text-[0.9375rem]", MUTED)}>{listedNeed}</p>
            {linkedinError && (
              <FieldError message={LINKEDIN_PROFILE_URL_HINT} />
            )}
          </div>

          <div>
            <h3 className="font-bold">Documents</h3>
            <p className={cn("mb-3", MUTED)}>
              At least one is needed before we can list you: a certificate, a
              degree, a licence or a government ID.
            </p>
            <VerificationDocumentUpload
              documents={documents}
              onDocumentsChange={setDocuments}
              onUpload={handleUpload}
              onRemove={handleRemove}
              maxFiles={MAX_VERIFICATION_DOCUMENTS}
              disabled={isUploading}
            />
          </div>

          <div className="space-y-2">
            <Label htmlFor="notes" className={LABEL}>
              Anything else we should know? (optional)
            </Label>
            <Textarea
              id="notes"
              value={notes}
              onChange={(e) => setNotes(e.target.value)}
              rows={3}
              maxLength={500}
              className={AREA}
            />
            <p className={cn("text-[0.9375rem]", MUTED)}>
              {notes.length} of 500 letters.
            </p>
          </div>
        </div>
      </Panel>

      <Panel title="What happens next">
        <ol className="list-decimal space-y-1 pl-5">
          <li>Our team looks at your LinkedIn profile and documents.</li>
          <li>We’ll email you when the check is done.</li>
          <li>Your profile is then listed, and learners can book you.</li>
        </ol>
        <p className={cn("mt-3", MUTED)}>
          If you skip this now, your profile stays unlisted until you finish
          from Settings → Verification.
        </p>
      </Panel>

      <Panel title="Your information and our terms">
        <div className="space-y-5">
          <TermsAndPrivacyAgreement
            onTermsChange={setTermsChecked}
            onPrivacyChange={setPrivacyChecked}
            onMarketingChange={setMarketingChecked}
            termsChecked={termsChecked}
            privacyChecked={privacyChecked}
            marketingChecked={marketingChecked}
          />
          {(!termsChecked || !privacyChecked) && (
            <p className={MUTED}>
              You must accept both agreements to continue.
            </p>
          )}
        </div>
      </Panel>

      {/* Error Display */}
      {error && (
        <Alert variant="destructive" data-field-error="" tabIndex={-1}>
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      )}

      <StepActions onBack={onBack}>
        <button
          type="submit"
          className={STEP_BUTTON}
          disabled={uploading || !termsChecked || !privacyChecked}
        >
          {uploading ? (
            <>
              <Loader2 className="h-4 w-4 animate-spin" />
              Uploading...
            </>
          ) : (
            "Continue"
          )}
        </button>
      </StepActions>
    </form>
  );
}
