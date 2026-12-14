import type { VerificationDocumentIssue } from "@prisma/client";

import { verificationReviewBody } from "@/lib/backoffice/people-door-bodies";
import {
  VERIFICATION_DOCUMENT_ISSUE_FIX,
  VERIFICATION_DOCUMENT_ISSUE_LABEL,
} from "@/lib/labels/verification-labels";

export type Decision = "APPROVED" | "NEEDS_INFO" | "REJECTED";

/** The audit log refuses a shorter reason, and the message is that reason. */
export const MESSAGE_MIN = 5;
/** Leaves room for the checklist inside the audit reason's 1,000 characters. */
export const MESSAGE_MAX = 800;

/** A reviewer's mark on one document: a reason code, or cleared after being marked. */
export const NO_PROBLEM = "OK";
export type DocumentVerdict = VerificationDocumentIssue | typeof NO_PROBLEM;
export type DocumentVerdicts = Readonly<Record<string, DocumentVerdict>>;

/** What the reviewer ticks; `audit` is how a ticked item reads in the audit reason. */
export const CHECKLIST = [
  {
    id: "name",
    label: "The name matches the profile",
    audit: "the name matches the profile",
  },
  {
    id: "credential",
    label: "The credential is readable and current",
    audit: "the credential is readable and current",
  },
  {
    id: "experience",
    label: "The documents support the claimed experience",
    audit: "the documents support the claimed experience",
  },
] as const;
export type ChecklistId = (typeof CHECKLIST)[number]["id"];

const PRESET_ISSUES: readonly VerificationDocumentIssue[] = [
  "UNCLEAR_SCAN",
  "EXPIRED",
  "NAME_MISMATCH",
  "MISSING_PAGE",
];

/** One tap fills the message with what is wrong and what to do, in the words the applicant already reads per document. */
export const MESSAGE_PRESETS = PRESET_ISSUES.map((issue) => ({
  label: VERIFICATION_DOCUMENT_ISSUE_LABEL[issue],
  message: `${VERIFICATION_DOCUMENT_ISSUE_LABEL[issue]}. ${VERIFICATION_DOCUMENT_ISSUE_FIX[issue]}`,
}));

export interface DecisionDraft {
  message: string;
  ticked: ReadonlySet<ChecklistId>;
  verdicts: DocumentVerdicts;
  documentCount: number;
}

const flaggedOther = (verdicts: DocumentVerdicts) =>
  Object.values(verdicts).includes("OTHER");

/** Why this decision cannot be sent yet, in the reviewer's words; null when it can. */
export function decisionBlocker(
  decision: Decision,
  draft: DecisionDraft,
): string | null {
  const written = draft.message.trim().length >= MESSAGE_MIN;
  if (decision !== "APPROVED") {
    return written
      ? null
      : `Write a message of at least ${MESSAGE_MIN} characters; the applicant reads it.`;
  }
  if (draft.documentCount === 0) {
    return "There are no documents, so this application cannot be approved. Ask for more instead.";
  }
  if (flaggedOther(draft.verdicts) && !written) {
    return "A document is marked Other: write a message that names it.";
  }
  if (written || draft.ticked.size === CHECKLIST.length) return null;
  return "Tick every check, or write a message, to approve.";
}

/**
 * The audit log's reason: the typed message, then the ticked checks. A blank
 * approval reads "Approved." and its checks. The applicant never sees this.
 */
export function auditReason(decision: Decision, draft: DecisionDraft): string {
  const typed = draft.message.trim();
  const base = typed || (decision === "APPROVED" ? "Approved." : "");
  const checks = CHECKLIST.filter((item) => draft.ticked.has(item.id)).map(
    (item) => item.audit,
  );
  return checks.length > 0 ? `${base} Checked: ${checks.join("; ")}.` : base;
}

/**
 * The review route's body. The one message is the audit reason and, when asking
 * for more or rejecting, what the applicant reads; an approval sends them no
 * text. A marked document carries its reason code and no note.
 */
export function decisionBody(decision: Decision, draft: DecisionDraft) {
  return verificationReviewBody({
    status: decision,
    reason: auditReason(decision, draft),
    applicantReason: draft.message,
    documentFeedback: Object.entries(draft.verdicts).map(
      ([documentId, verdict]) =>
        verdict === NO_PROBLEM
          ? { documentId, isValid: true }
          : { documentId, isValid: false, issue: verdict },
    ),
  });
}
