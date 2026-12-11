"use client";

import Image from "next/image";
import { useId, useState } from "react";

import { Section } from "@/components/dashboard/Section";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import type { VerificationItem } from "@/lib/backoffice/people-list-schemas";
import { isPreviewableMimeType } from "@/lib/documents/urls";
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

/** The select's value before the reviewer has marked the document either way. */
const UNMARKED = "";

const VERDICT_VALUES: readonly DocumentVerdict[] = [
  NO_PROBLEM,
  ...VERIFICATION_DOCUMENT_ISSUE_VALUES,
];

const documentName = (document: ApplicationDocument) =>
  document.description || document.originalName || document.fileName;

/** The file through the download route every reviewer already opens it by, shown in place. */
function DocumentPreview({
  document,
  src,
}: Readonly<{ document: ApplicationDocument; src: string }>) {
  const name = documentName(document);
  if (!isPreviewableMimeType(document.mimeType, document.originalName)) {
    return (
      <p className="rounded-lg border bg-muted/30 p-6 text-center text-sm text-muted-foreground">
        This file type cannot be shown here. Open it in a new tab to download
        it.
      </p>
    );
  }
  if (document.mimeType.startsWith("image/")) {
    return (
      <div className="relative h-[80vh] w-full rounded-lg border">
        <Image
          src={src}
          alt={name}
          fill
          unoptimized
          className="object-contain"
        />
      </div>
    );
  }
  return (
    <iframe
      title={name}
      src={src}
      className="h-[80vh] w-full rounded-lg border bg-background"
    />
  );
}

/** Marks what is wrong with one document; the applicant reads the chosen sentence. */
function DocumentProblem({
  verdict,
  onChange,
}: Readonly<{
  verdict: DocumentVerdict | undefined;
  onChange: (verdict: DocumentVerdict) => void;
}>) {
  const id = useId();
  return (
    <div className="space-y-1.5">
      <Label htmlFor={id}>Problem with this document</Label>
      <select
        id={id}
        className="w-full rounded-md border border-border bg-background px-2 py-1.5 text-sm"
        value={verdict ?? UNMARKED}
        onChange={(event) => {
          const picked = VERDICT_VALUES.find((v) => v === event.target.value);
          if (picked) onChange(picked);
        }}
      >
        <option value={UNMARKED} disabled>
          Not marked
        </option>
        <option value={NO_PROBLEM}>No problem</option>
        {VERIFICATION_DOCUMENT_ISSUE_VALUES.map((issue) => (
          <option key={issue} value={issue}>
            {VERIFICATION_DOCUMENT_ISSUE_LABEL[issue]}
          </option>
        ))}
      </select>
    </div>
  );
}

/**
 * The application's documents, one at a time: a switcher, the file in place,
 * a link that opens it in a new tab, and the reviewer's mark on it.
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
  const [at, setAt] = useState(0);
  const current = documents[Math.min(at, documents.length - 1)];

  if (!current) {
    return (
      <Section variant="card" title="Documents">
        <p className="text-sm text-muted-foreground">
          No documents are attached, so this application cannot be approved.
        </p>
      </Section>
    );
  }

  const src = `${documentDownloadPath(current.id)}?disposition=inline`;

  return (
    <Section
      variant="card"
      title={`Documents (${documents.length})`}
      actions={
        <Button variant="outline" size="sm" asChild>
          <a href={src} target="_blank" rel="noopener noreferrer">
            Open in new tab
          </a>
        </Button>
      }
    >
      <div className="space-y-4">
        {documents.length > 1 && (
          <fieldset className="m-0 flex min-w-0 flex-wrap gap-2 border-0 p-0">
            <legend className="sr-only">Choose a document</legend>
            {documents.map((document, index) => (
              <Button
                key={document.id}
                type="button"
                size="sm"
                variant={document.id === current.id ? "default" : "outline"}
                aria-pressed={document.id === current.id}
                className="h-auto max-w-full whitespace-normal py-1 text-left"
                onClick={() => setAt(index)}
              >
                {documentName(document)}
              </Button>
            ))}
          </fieldset>
        )}
        <p className="break-words text-sm font-medium text-foreground">
          {documentName(current)}
          <span className="ml-2 font-normal text-muted-foreground">
            {current.originalName}
          </span>
        </p>
        {onVerdict && (
          <DocumentProblem
            verdict={verdicts[current.id]}
            onChange={(verdict) => onVerdict(current.id, verdict)}
          />
        )}
        <DocumentPreview key={current.id} document={current} src={src} />
      </div>
    </Section>
  );
}
