"use client";

import { Button } from "@/components/ui/button";
import { Progress } from "@/components/ui/progress";
import { formatFileSize } from "@/lib/documents/document-utils";
import { cn } from "@/utils/tailwind";

import type { UploadRowModel } from "./useMultipartUpload";

interface UploadRowActions {
  onPause?: () => void;
  onResume?: () => void;
  onCancel?: () => void;
  onRetry?: () => void;
  onRemove?: () => void;
  /** Clears a finished row locally; the upload itself is kept. */
  onDismiss?: () => void;
}

const percentOf = (row: UploadRowModel) =>
  row.sizeBytes > 0
    ? Math.min(100, Math.floor((row.uploadedBytes / row.sizeBytes) * 100))
    : 0;

/** The row's state as words; the same text is announced to screen readers. */
function uploadRowLabel(row: UploadRowModel): string {
  const percent = percentOf(row);
  switch (row.state) {
    case "queued":
      return "Waiting";
    case "checking":
      return "Checking the file";
    case "uploading":
      return `${percent}% · ${formatFileSize(row.uploadedBytes)} of ${formatFileSize(row.sizeBytes)}`;
    case "resumable":
      return row.message
        ? `Paused at ${percent}%. ${row.message}`
        : `Paused at ${percent}%`;
    case "assembling":
      return "Putting the file together";
    case "verifying":
      return "Checking the video";
    case "failed":
      return `${row.message ?? "The upload failed."}${row.retryable ? " Retrying can help." : ""}`;
    case "rejected":
      return row.message ?? "This file can't be used.";
    case "done":
      return "Uploaded";
  }
}

/** One upload: name, size, a labelled progress bar, its state and the actions that state allows. */
export function UploadRow({
  row,
  ...actions
}: Readonly<{ row: UploadRowModel } & UploadRowActions>) {
  const percent = percentOf(row);
  const label = uploadRowLabel(row);
  const showBar = row.state === "uploading" || row.state === "resumable";
  const action = (text: string, onClick: (() => void) | undefined) =>
    onClick ? (
      <Button
        type="button"
        size="sm"
        variant="ghost"
        className="h-7"
        aria-label={`${text} ${row.name}`}
        onClick={onClick}
      >
        {text}
      </Button>
    ) : null;

  return (
    <div
      role="group"
      aria-label={`Upload of ${row.name}`}
      className="flex flex-wrap items-center gap-3 rounded-lg border border-border px-3 py-2 text-xs"
    >
      <div className="min-w-0 flex-1 space-y-1">
        <p className="truncate font-medium text-foreground">
          {row.name}{" "}
          <span className="font-normal text-muted-foreground">
            {formatFileSize(row.sizeBytes)}
          </span>
        </p>
        {showBar && (
          <Progress
            value={percent}
            aria-label={`Upload progress for ${row.name}`}
            className="h-1.5"
          />
        )}
        <p
          role="status"
          aria-live="polite"
          className={cn(
            "text-muted-foreground",
            (row.state === "failed" || row.state === "rejected") &&
              "text-destructive",
            row.state === "done" && "text-emerald-700 dark:text-emerald-400",
          )}
        >
          {label}
        </p>
        {row.state === "checking" && row.readingFile && (
          <p className="text-muted-foreground">
            The whole file is read before it uploads, so a large file can take a
            while.
          </p>
        )}
      </div>
      <div className="flex items-center gap-1">
        {row.state === "queued" && action("Remove", actions.onRemove)}
        {row.state === "checking" && action("Cancel", actions.onCancel)}
        {row.state === "uploading" && (
          <>
            {action("Pause", actions.onPause)}
            {action("Cancel", actions.onCancel)}
          </>
        )}
        {row.state === "resumable" && (
          <>
            {action("Resume", actions.onResume)}
            {action("Cancel", actions.onCancel)}
          </>
        )}
        {row.state === "failed" && (
          <>
            {row.retryable && action("Retry", actions.onRetry)}
            {action("Remove", actions.onRemove)}
          </>
        )}
        {row.state === "rejected" && action("Remove", actions.onRemove)}
        {row.state === "done" && action("Dismiss", actions.onDismiss)}
      </div>
    </div>
  );
}
