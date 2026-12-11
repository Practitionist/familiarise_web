"use client";

import { useState } from "react";
import * as z from "zod";
import Image from "next/image";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { Label } from "@/components/ui/label";
import { Badge } from "@/components/ui/badge";
import { Avatar, AvatarFallback, AvatarImage } from "@/components/ui/avatar";
import { Card, CardContent } from "@/components/ui/card";
import { Separator } from "@/components/ui/separator";
import { Switch } from "@/components/ui/switch";
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "@/components/ui/collapsible";
import {
  CheckCircle2,
  XCircle,
  AlertCircle,
  FileText,
  Eye,
  ExternalLink,
  ChevronDown,
  Loader2,
  User,
  Briefcase,
  GraduationCap,
  Award,
} from "lucide-react";
import { useToast } from "@/hooks/use-toast";
import type { VerificationDocumentIssue } from "@prisma/client";
import {
  VERIFICATION_DOCUMENT_ISSUE_LABEL,
  VERIFICATION_DOCUMENT_ISSUE_VALUES,
} from "@/lib/labels/verification-labels";
import { StatusBadge } from "@/components/dashboard/StatusBadge";
import { opsReasonSchema } from "@/lib/backoffice/ops-reason";
import { verificationReviewBody } from "@/lib/backoffice/people-door-bodies";
import type { VerificationItem } from "@/lib/backoffice/people-list-schemas";
import { verificationStatus } from "@/lib/labels/backoffice-labels";
import { documentDownloadPath } from "@/lib/verification/documents";
import { OperatorTime } from "@/lib/time/operator-time";
import { calendarYear } from "@/utils/calendar-day";

interface DocumentFeedback {
  documentId: string;
  isValid: boolean;
  staffFeedback: string;
  /** Required when isValid is false — the consultant reads the label. */
  issue?: VerificationDocumentIssue;
}

interface VerificationReviewModalProps {
  verification: VerificationItem | null;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onVerificationComplete: () => void;
  apiBasePath?: string; // Allow customization for admin vs staff
}

export function VerificationReviewModal({
  verification,
  open,
  onOpenChange,
  onVerificationComplete,
  apiBasePath = "/api/admin/verification",
}: VerificationReviewModalProps) {
  const [submitting, setSubmitting] = useState(false);
  const [rejectionReason, setRejectionReason] = useState("");
  const [feedbackDetails, setFeedbackDetails] = useState("");
  const [auditReason, setAuditReason] = useState("");
  const [documentFeedback, setDocumentFeedback] = useState<
    Record<string, DocumentFeedback>
  >({});
  const [showDetailedFeedback, setShowDetailedFeedback] = useState(false);
  const { toast } = useToast();

  const resetForm = () => {
    setRejectionReason("");
    setFeedbackDetails("");
    setAuditReason("");
    setDocumentFeedback({});
    setShowDetailedFeedback(false);
  };

  // A new applicant starts from an empty form, however the last one was dismissed.
  const [formFor, setFormFor] = useState(verification?.id ?? null);
  if ((verification?.id ?? null) !== formFor) {
    setFormFor(verification?.id ?? null);
    resetForm();
  }

  const handleDocumentValidityChange = (docId: string, isValid: boolean) => {
    setDocumentFeedback((prev) => ({
      ...prev,
      [docId]: {
        ...prev[docId],
        documentId: docId,
        isValid,
        staffFeedback: prev[docId]?.staffFeedback || "",
      },
    }));
  };

  const handleDocumentIssueChange = (
    docId: string,
    issue: VerificationDocumentIssue,
  ) => {
    setDocumentFeedback((prev) => ({
      ...prev,
      [docId]: {
        documentId: docId,
        isValid: false,
        staffFeedback: prev[docId]?.staffFeedback || "",
        issue,
      },
    }));
  };

  const handleDocumentFeedbackChange = (docId: string, feedback: string) => {
    setDocumentFeedback((prev) => ({
      ...prev,
      [docId]: {
        ...prev[docId],
        documentId: docId,
        isValid: prev[docId]?.isValid ?? true,
        staffFeedback: feedback,
      },
    }));
  };

  // The decision doors stay off until their reasons would pass the server's checks.
  const auditReasonReady = opsReasonSchema.safeParse(auditReason).success;
  const applicantReasonReady = rejectionReason.trim().length > 0;
  // The review door refuses to approve a request with no documents (NO_DOCUMENTS); Approve mirrors it.
  const hasDocuments = (verification?.documents.length ?? 0) > 0;

  const handleVerification = async (
    status: "APPROVED" | "REJECTED" | "NEEDS_INFO",
  ) => {
    if (!verification) return;

    // Validate required fields for rejection
    if (
      (status === "REJECTED" || status === "NEEDS_INFO") &&
      !rejectionReason.trim()
    ) {
      toast({
        title: "Reason Required",
        description:
          "Please provide a brief reason for rejection or requesting changes.",
        variant: "destructive",
      });
      return;
    }

    const reason = opsReasonSchema.safeParse(auditReason);
    if (!reason.success) {
      toast({
        title: "Reason Required",
        description: reason.error.issues[0]?.message,
        variant: "destructive",
      });
      return;
    }

    try {
      setSubmitting(true);

      // Every flagged document needs a reason code; the server refuses otherwise.
      const docFeedbackArray = Object.values(documentFeedback).filter(
        (df) => df.documentId,
      );
      const unreasoned = docFeedbackArray.some(
        (df) => !df.isValid && !df.issue,
      );
      if (unreasoned) {
        toast({
          title: "Pick a reason",
          description:
            "Choose what is wrong with each document you mark invalid so the applicant knows what to fix.",
          variant: "destructive",
        });
        setSubmitting(false);
        return;
      }
      const payload = verificationReviewBody({
        status,
        reason: reason.data,
        applicantReason: rejectionReason,
        feedbackDetails,
        documentFeedback: docFeedbackArray,
      });

      const response = await fetch(`${apiBasePath}/${verification.id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });

      if (!response.ok) {
        const refusal = z
          .object({ error: z.string() })
          .safeParse(await response.json().catch(() => null));
        throw new Error(
          refusal.success
            ? refusal.data.error
            : "Failed to update verification",
        );
      }

      const statusMessages = {
        APPROVED: "Profile has been approved and verified",
        REJECTED: "Profile has been rejected",
        NEEDS_INFO: "Additional information has been requested",
      };

      toast({
        title: "Verification Updated",
        description: statusMessages[status],
      });

      resetForm();
      onOpenChange(false);
      onVerificationComplete();
    } catch (error) {
      toast({
        title: "Couldn't save the review",
        description:
          error instanceof Error
            ? error.message
            : "Failed to update verification",
        variant: "destructive",
      });
    } finally {
      setSubmitting(false);
    }
  };

  if (!verification) return null;

  const consultant = verification.consultant;

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-3xl max-h-[90vh] overflow-y-auto scrollbar-hide">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <User className="h-5 w-5" />
            Profile Verification Review
          </DialogTitle>
          <DialogDescription>
            Review consultant profile, documents, and provide feedback
          </DialogDescription>
        </DialogHeader>

        <div className="space-y-6">
          {/* Profile Header */}
          <div className="flex items-center gap-4 p-4 rounded-lg bg-zinc-50 dark:bg-zinc-900">
            <Avatar className="h-16 w-16">
              <AvatarImage src={consultant.image || ""} />
              <AvatarFallback className="text-lg">
                {(consultant.name || "?")
                  .split(" ")
                  .map((n: string) => n[0])
                  .join("")
                  .toUpperCase()
                  .slice(0, 2)}
              </AvatarFallback>
            </Avatar>
            <div className="flex-1">
              <h3 className="text-lg font-semibold">
                {consultant.name || "Unnamed"}
              </h3>
              <p className="text-sm text-zinc-500">{consultant.email}</p>
              {consultant.linkedinUrl && (
                <a
                  href={consultant.linkedinUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="flex items-center gap-1 text-sm text-blue-600 hover:text-blue-700 hover:underline mt-0.5"
                >
                  <Image
                    src="https://upload.wikimedia.org/wikipedia/commons/c/ca/LinkedIn_logo_initials.png"
                    alt="LinkedIn"
                    width={12}
                    height={12}
                    className="w-3 h-3"
                  />
                  LinkedIn Profile
                  <ExternalLink className="h-3 w-3" />
                </a>
              )}
              <div className="flex items-center gap-2 mt-1">
                {consultant.domain && (
                  <Badge variant="secondary">{consultant.domain}</Badge>
                )}
                {consultant.experience !== null && (
                  <span className="text-xs text-zinc-500">
                    {consultant.experience} years exp.
                  </span>
                )}
              </div>
            </div>
            <StatusBadge {...verificationStatus(verification.status)} />
          </div>

          {/* Applicant Notes */}
          {verification.notes && (
            <div className="bg-amber-50 dark:bg-amber-950/30 p-4 rounded-lg border border-amber-100 dark:border-amber-900">
              <Label className="text-sm font-medium text-amber-800 dark:text-amber-200 flex items-center gap-2">
                <FileText className="h-4 w-4" />
                Applicant Notes
              </Label>
              <p className="text-sm text-amber-700 dark:text-amber-300 mt-1 whitespace-pre-wrap">
                {verification.notes}
              </p>
            </div>
          )}

          {/* Professional Headline */}
          {consultant.headline && (
            <div>
              <Label className="text-sm font-medium">
                Professional Headline
              </Label>
              <p className="text-sm font-medium text-zinc-900 dark:text-zinc-100 mt-1">
                {consultant.headline}
              </p>
            </div>
          )}

          {/* Short Bio */}
          {consultant.bio && (
            <div>
              <Label className="text-sm font-medium">Short Bio</Label>
              <p className="text-sm text-zinc-600 dark:text-zinc-400 mt-1">
                {consultant.bio}
              </p>
            </div>
          )}

          {/* Professional Summary (Description) */}
          {consultant.description && (
            <div>
              <Label className="text-sm font-medium">
                Professional Summary
              </Label>
              <p className="text-sm text-zinc-600 dark:text-zinc-400 mt-1 whitespace-pre-wrap">
                {consultant.description}
              </p>
            </div>
          )}

          {/* Specializations (Sub-domains) */}
          {consultant.subDomains && consultant.subDomains.length > 0 && (
            <div>
              <Label className="text-sm font-medium">Specializations</Label>
              <div className="flex flex-wrap gap-2 mt-1">
                {consultant.subDomains.map((subDomain, idx) => (
                  <Badge key={idx} variant="outline">
                    {subDomain.name}
                  </Badge>
                ))}
              </div>
            </div>
          )}

          {/* Work Experience */}
          {consultant.workExperiences &&
            consultant.workExperiences.length > 0 && (
              <Collapsible>
                <CollapsibleTrigger className="flex items-center gap-2 text-sm font-medium w-full">
                  <Briefcase className="h-4 w-4" />
                  Work Experience ({consultant.workExperiences.length})
                  <ChevronDown className="h-4 w-4 ml-auto" />
                </CollapsibleTrigger>
                <CollapsibleContent className="mt-2 space-y-2">
                  {consultant.workExperiences.map((exp) => (
                    <Card key={exp.id}>
                      <CardContent className="p-3">
                        <p className="font-medium">{exp.title}</p>
                        <p className="text-sm text-zinc-500">{exp.company}</p>
                        <p className="text-xs text-zinc-400">
                          {calendarYear(exp.startDate)} -{" "}
                          {exp.current
                            ? "Present"
                            : exp.endDate
                              ? calendarYear(exp.endDate)
                              : ""}
                        </p>
                      </CardContent>
                    </Card>
                  ))}
                </CollapsibleContent>
              </Collapsible>
            )}

          {/* Education */}
          {consultant.education && consultant.education.length > 0 && (
            <Collapsible>
              <CollapsibleTrigger className="flex items-center gap-2 text-sm font-medium w-full">
                <GraduationCap className="h-4 w-4" />
                Education ({consultant.education.length})
                <ChevronDown className="h-4 w-4 ml-auto" />
              </CollapsibleTrigger>
              <CollapsibleContent className="mt-2 space-y-2">
                {consultant.education.map((edu) => (
                  <Card key={edu.id}>
                    <CardContent className="p-3">
                      <p className="font-medium">
                        {edu.degree} in {edu.field}
                      </p>
                      <p className="text-sm text-zinc-500">{edu.institution}</p>
                      <p className="text-xs text-zinc-400">
                        {edu.startYear} - {edu.endYear || "Present"}
                      </p>
                    </CardContent>
                  </Card>
                ))}
              </CollapsibleContent>
            </Collapsible>
          )}

          {/* Certifications */}
          {consultant.certifications &&
            consultant.certifications.length > 0 && (
              <Collapsible>
                <CollapsibleTrigger className="flex items-center gap-2 text-sm font-medium w-full">
                  <Award className="h-4 w-4" />
                  Certifications ({consultant.certifications.length})
                  <ChevronDown className="h-4 w-4 ml-auto" />
                </CollapsibleTrigger>
                <CollapsibleContent className="mt-2 space-y-2">
                  {consultant.certifications.map((cert) => (
                    <Card key={cert.id}>
                      <CardContent className="p-3">
                        <p className="font-medium">{cert.name}</p>
                        <p className="text-sm text-zinc-500">{cert.issuer}</p>
                        <p className="text-xs text-zinc-400">
                          Issued:{" "}
                          <OperatorTime value={cert.issueDate} kind="date" />
                        </p>
                      </CardContent>
                    </Card>
                  ))}
                </CollapsibleContent>
              </Collapsible>
            )}

          <Separator />

          {/* Documents with per-document feedback */}
          <div>
            <Label className="text-sm font-medium flex items-center gap-2">
              <FileText className="h-4 w-4" />
              Verification Documents ({verification.documents.length})
            </Label>
            {!hasDocuments && (
              <p className="mt-2 text-sm text-muted-foreground">
                No documents are attached, so this request cannot be approved.
                Use Request Changes to ask for them.
              </p>
            )}
            <div className="space-y-3 mt-2">
              {verification.documents.map((doc) => (
                <Card key={doc.id}>
                  <CardContent className="p-3">
                    <div className="flex items-start justify-between gap-4">
                      <div className="flex-1">
                        <div className="flex items-center gap-2">
                          <p className="font-medium text-sm">
                            {doc.description || doc.fileName || "Document"}
                          </p>
                          <Button
                            variant="ghost"
                            size="sm"
                            className="h-6 px-2 text-blue-600 hover:text-blue-700"
                            onClick={(e) => {
                              e.preventDefault();
                              e.stopPropagation();
                              window.open(
                                `${documentDownloadPath(doc.id)}?disposition=inline`,
                                "_blank",
                                "noopener,noreferrer",
                              );
                            }}
                          >
                            <Eye className="h-3 w-3 mr-1" />
                            View
                            <ExternalLink className="h-3 w-3 ml-1" />
                          </Button>
                        </div>
                        {documentFeedback[doc.id]?.isValid === false ? (
                          <div className="mt-2">
                            <select
                              aria-label="Reason this document is invalid"
                              className="h-8 w-full rounded-md border border-zinc-200 bg-white px-2 text-sm"
                              value={documentFeedback[doc.id]?.issue ?? ""}
                              onChange={(e) =>
                                handleDocumentIssueChange(
                                  doc.id,
                                  e.target.value as VerificationDocumentIssue,
                                )
                              }
                            >
                              <option value="" disabled>
                                Why is it invalid?
                              </option>
                              {VERIFICATION_DOCUMENT_ISSUE_VALUES.map(
                                (code) => (
                                  <option key={code} value={code}>
                                    {VERIFICATION_DOCUMENT_ISSUE_LABEL[code]}
                                  </option>
                                ),
                              )}
                            </select>
                          </div>
                        ) : null}
                        <div className="mt-2">
                          <Input
                            placeholder="Add feedback for this document..."
                            value={
                              documentFeedback[doc.id]?.staffFeedback || ""
                            }
                            onChange={(e) =>
                              handleDocumentFeedbackChange(
                                doc.id,
                                e.target.value,
                              )
                            }
                            className="text-sm h-8"
                          />
                        </div>
                      </div>
                      <div className="flex items-center gap-2">
                        <Label
                          htmlFor={`valid-${doc.id}`}
                          className="text-xs text-zinc-500"
                        >
                          Valid
                        </Label>
                        <Switch
                          id={`valid-${doc.id}`}
                          checked={documentFeedback[doc.id]?.isValid ?? true}
                          onCheckedChange={(checked) =>
                            handleDocumentValidityChange(doc.id, checked)
                          }
                        />
                      </div>
                    </div>
                  </CardContent>
                </Card>
              ))}
            </div>
          </div>

          <Separator />

          {/* Feedback Section */}
          <div className="space-y-4">
            <div>
              <Label
                htmlFor="rejectionReason"
                className="flex items-center gap-1"
              >
                Brief Reason
                <span className="text-xs text-zinc-400">
                  (Required for reject/request changes)
                </span>
              </Label>
              <Input
                id="rejectionReason"
                placeholder="e.g., Certificate appears expired, Missing ID verification"
                value={rejectionReason}
                onChange={(e) => setRejectionReason(e.target.value)}
                className="mt-1"
              />
            </div>

            <Collapsible
              open={showDetailedFeedback}
              onOpenChange={setShowDetailedFeedback}
            >
              <CollapsibleTrigger className="flex items-center gap-2 text-sm text-zinc-500 hover:text-zinc-700">
                <ChevronDown
                  className={`h-4 w-4 transition-transform ${showDetailedFeedback ? "rotate-180" : ""}`}
                />
                Add detailed feedback (optional)
              </CollapsibleTrigger>
              <CollapsibleContent className="mt-2">
                <Textarea
                  placeholder="Provide detailed feedback explaining what needs to be fixed or why the profile is being rejected..."
                  value={feedbackDetails}
                  onChange={(e) => setFeedbackDetails(e.target.value)}
                  rows={4}
                />
              </CollapsibleContent>
            </Collapsible>

            <div>
              <Label htmlFor="auditReason">
                Reason for the audit log{" "}
                <span className="text-xs text-zinc-400">
                  (required, at least 5 characters; the applicant does not see
                  it)
                </span>
              </Label>
              <Textarea
                id="auditReason"
                placeholder="e.g., ID and certificates match the profile"
                value={auditReason}
                onChange={(e) => setAuditReason(e.target.value)}
                rows={2}
                className="mt-1"
              />
            </div>
          </div>
        </div>

        <DialogFooter className="gap-2 sm:gap-0">
          <Button
            variant="outline"
            onClick={() => {
              resetForm();
              onOpenChange(false);
            }}
            disabled={submitting}
          >
            Cancel
          </Button>
          <Button
            variant="outline"
            className="text-amber-600 border-amber-200 hover:bg-amber-50"
            onClick={() => handleVerification("NEEDS_INFO")}
            disabled={submitting || !auditReasonReady || !applicantReasonReady}
          >
            {submitting ? (
              <Loader2 className="h-4 w-4 mr-2 animate-spin" />
            ) : (
              <AlertCircle className="h-4 w-4 mr-2" />
            )}
            Request Changes
          </Button>
          <Button
            variant="outline"
            className="text-red-600 border-red-200 hover:bg-red-50"
            onClick={() => handleVerification("REJECTED")}
            disabled={submitting || !auditReasonReady || !applicantReasonReady}
          >
            {submitting ? (
              <Loader2 className="h-4 w-4 mr-2 animate-spin" />
            ) : (
              <XCircle className="h-4 w-4 mr-2" />
            )}
            Reject
          </Button>
          <Button
            className="bg-green-600 hover:bg-green-700"
            onClick={() => handleVerification("APPROVED")}
            disabled={submitting || !auditReasonReady || !hasDocuments}
          >
            {submitting ? (
              <Loader2 className="h-4 w-4 mr-2 animate-spin" />
            ) : (
              <CheckCircle2 className="h-4 w-4 mr-2" />
            )}
            Approve
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

export default VerificationReviewModal;
