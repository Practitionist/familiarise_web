"use client";

import { useCallback, useState } from "react";
import { ExternalLink, FileText, Loader2, Trash2 } from "lucide-react";

import { Button } from "@/components/ui/button";
import { UploadDropzone } from "@/components/uploads/UploadDropzone";
import { UploadRow } from "@/components/uploads/UploadRow";
import {
  useSingleUpload,
  type SingleUploadFailure,
  type SingleUploadProgress,
} from "@/components/uploads/useSingleUpload";
import { useToast } from "@/hooks/use-toast";
import { formatFileSize } from "@/lib/documents/document-utils";
import { FileActionError } from "@/lib/documents/file-errors";
import {
  CERTIFICATE_FILE_ACCEPT,
  CERTIFICATE_FILE_MAX_BYTES,
  CERTIFICATE_FILE_TYPES_LABEL,
  certificateFileUrl,
  type CertificateFileView,
} from "@/lib/profiles/certificate-file-contract";
import {
  removeCertificateFile,
  uploadCertificateFile,
} from "@/lib/profiles/certificate-file-client";

/** Refusals a retry of the same file can get past. */
const RETRYABLE = new Set([
  "NETWORK",
  "STORAGE_UNAVAILABLE",
  "SERVER_ERROR",
  "RATE_LIMITED",
  "STORAGE_MISSING",
]);

function classify(error: unknown): SingleUploadFailure {
  if (error instanceof FileActionError) {
    return { message: error.message, retryable: RETRYABLE.has(error.code) };
  }
  return { message: "Couldn't attach the file. Try again.", retryable: true };
}

/**
 * The certificate file on one saved certification: its name, View, Replace and
 * Remove. The file is private; View opens it through the access-checked route.
 */
export function CertificateFileRow({
  certificationId,
  certificationName,
  file,
  onChange,
}: Readonly<{
  certificationId: string;
  certificationName: string;
  file: CertificateFileView | null;
  onChange: (file: CertificateFileView | null) => void;
}>) {
  const { toast } = useToast();
  const [removing, setRemoving] = useState(false);
  const upload = useCallback(
    (picked: File, progress: (p: SingleUploadProgress) => void) =>
      uploadCertificateFile(certificationId, picked, (stage) =>
        progress(
          stage.kind === "uploading"
            ? { state: "uploading", percent: stage.percent }
            : { state: "checking" },
        ),
      ),
    [certificationId],
  );
  const { row, busy, start, retry, clear } = useSingleUpload({
    upload,
    classify,
    onDone: onChange,
  });

  const remove = async () => {
    setRemoving(true);
    try {
      await removeCertificateFile(certificationId);
      clear();
      onChange(null);
      toast({ title: "Certificate file removed" });
    } catch (error) {
      toast({
        title: "Couldn't remove the file",
        description: error instanceof Error ? error.message : undefined,
        variant: "destructive",
      });
    } finally {
      setRemoving(false);
    }
  };

  const disabled = busy || removing;
  return (
    <div
      role="group"
      aria-label={`Certificate file for ${certificationName}`}
      className="mt-3 space-y-2"
    >
      {file && (
        <div className="flex flex-wrap items-center gap-2 rounded-lg border border-border px-3 py-2 text-xs">
          <FileText className="h-4 w-4 text-muted-foreground" aria-hidden />
          <span className="min-w-0 flex-1 truncate font-medium text-foreground">
            {file.originalName}{" "}
            <span className="font-normal text-muted-foreground">
              {formatFileSize(file.sizeBytes)}
            </span>
          </span>
          <Button
            asChild
            type="button"
            size="sm"
            variant="ghost"
            className="h-7"
          >
            <a
              href={`${certificateFileUrl(certificationId)}?disposition=inline`}
              target="_blank"
              rel="noopener noreferrer"
              aria-label={`View the certificate file for ${certificationName}`}
            >
              <ExternalLink className="mr-1 h-3 w-3" aria-hidden />
              View
            </a>
          </Button>
          <Button
            type="button"
            size="sm"
            variant="ghost"
            className="h-7 text-destructive hover:text-destructive"
            disabled={disabled}
            onClick={() => void remove()}
            aria-label={`Remove the certificate file for ${certificationName}`}
          >
            {removing ? (
              <Loader2 className="mr-1 h-3 w-3 animate-spin" aria-hidden />
            ) : (
              <Trash2 className="mr-1 h-3 w-3" aria-hidden />
            )}
            Remove
          </Button>
        </div>
      )}
      <UploadDropzone
        label={
          file ? "Replace the certificate file" : "Attach the certificate file"
        }
        hint={`${CERTIFICATE_FILE_TYPES_LABEL}, up to ${Math.round(CERTIFICATE_FILE_MAX_BYTES / 1024 / 1024)} MB. Only you and our verification team can open it.`}
        accept={CERTIFICATE_FILE_ACCEPT}
        disabled={disabled}
        onFiles={([picked]) => void start(picked)}
      />
      {row && (
        <UploadRow
          row={row}
          // No retry while a removal is pending: the two would race to set the shown file.
          onRetry={removing ? undefined : retry}
          onRemove={clear}
        />
      )}
    </div>
  );
}
