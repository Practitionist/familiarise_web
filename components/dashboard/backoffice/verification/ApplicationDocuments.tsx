"use client";

import { Panel, PanelRows } from "@/components/dashboard/Panel";
import { Segmented } from "@/components/dashboard/Segmented";
import { SelectField } from "@/components/dashboard/form/fields";
import type { VerificationItem } from "@/lib/backoffice/people-list-schemas";
import {
  VERIFICATION_DOCUMENT_ISSUE_LABEL,
  VERIFICATION_DOCUMENT_ISSUE_VALUES,
} from "@/lib/labels/verification-labels";
import { documentDownloadPath } from "@/lib/verification/documents";

import {
  NO_PROBLEM,
  type DocumentVerdict,
  type DocumentVerdicts,
} from "./verification-decision";

type ApplicationDocument = VerificationItem["documents"][number];

const documentName = (document: ApplicationDocument) =>
  document.description || document.originalName || document.fileName;

/** Whether one document is fine and, if not, what is wrong: the applicant reads that sentence. */
function Verdict({
  name,
  verdict,
  onChange,
}: Readonly<{
  name: string;
  verdict: DocumentVerdict | undefined;
  onChange: (verdict: DocumentVerdict) => void;
}>) {
  const problem = verdict !== undefined && verdict !== NO_PROBLEM;
  let pressed: "fine" | "problem" | "" = "";
  if (verdict !== undefined) pressed = problem ? "problem" : "fine";
  return (
    <>
      <Segmented
        label={`Is ${name} fine?`}
        value={pressed}
        options={[
          { value: "fine", label: "Fine" },
          { value: "problem", label: "Has a problem" },
        ]}
        onChange={(next) =>
          onChange(
            next === "problem"
              ? VERIFICATION_DOCUMENT_ISSUE_VALUES[0]
              : NO_PROBLEM,
          )
        }
      />
      {problem && (
        <SelectField
          label={`What is wrong with ${name}?`}
          className="w-full sm:max-w-sm"
          value={verdict}
          options={VERIFICATION_DOCUMENT_ISSUE_VALUES.map((issue) => ({
            value: issue,
            label: VERIFICATION_DOCUMENT_ISSUE_LABEL[issue],
          }))}
          onChange={(picked) => {
            const issue = VERIFICATION_DOCUMENT_ISSUE_VALUES.find(
              (value) => value === picked,
            );
            if (issue) onChange(issue);
          }}
        />
      )}
    </>
  );
}

/**
 * The application's documents, one ruled row each: the file, opened in a new
 * tab through the download route, and the reviewer's mark on it.
 */
export function ApplicationDocuments({
  documents,
  verdicts,
  onVerdict,
}: Readonly<{
  documents: VerificationItem["documents"];
  verdicts: DocumentVerdicts;
  /** Absent once the application is decided: the marks can no longer change. */
  onVerdict?: (documentId: string, verdict: DocumentVerdict) => void;
}>) {
  return (
    <Panel title="Documents" count={documents.length || undefined}>
      {documents.length === 0 ? (
        <p className="px-4 py-3 text-sm text-muted-foreground sm:px-5">
          No documents are attached, so this application cannot be approved.
        </p>
      ) : (
        <PanelRows>
          {documents.map((document) => (
            <li
              key={document.id}
              className="flex flex-wrap items-center gap-x-4 gap-y-2 px-4 py-3 sm:px-5"
            >
              <div className="min-w-0 flex-1 basis-40">
                <a
                  href={`${documentDownloadPath(document.id)}?disposition=inline`}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="break-words text-sm font-medium underline underline-offset-4"
                >
                  {documentName(document)}
                </a>
                <p className="break-words text-[13px] text-muted-foreground">
                  {document.originalName} · opens in a new tab
                </p>
              </div>
              {onVerdict && (
                <Verdict
                  name={documentName(document)}
                  verdict={verdicts[document.id]}
                  onChange={(verdict) => onVerdict(document.id, verdict)}
                />
              )}
            </li>
          ))}
        </PanelRows>
      )}
    </Panel>
  );
}
