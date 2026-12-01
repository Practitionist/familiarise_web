"use client";

import { AlertCircle, Loader2 } from "lucide-react";

import { Progress } from "@/components/ui/progress";
import type { ImageUploadProgress } from "@/lib/storage/image-upload-client";

/** Upload percent, then "Checking the image", then the refusal's reason if one came back. */
export function ImageUploadStatus({
  progress,
}: Readonly<{ progress: ImageUploadProgress | null }>) {
  if (!progress) return null;
  switch (progress.kind) {
    case "uploading":
      return (
        <div className="space-y-1" aria-live="polite">
          <p className="text-xs text-muted-foreground">
            Uploading… {progress.percent}%
          </p>
          <Progress
            value={progress.percent}
            className="h-1"
            aria-label="Upload progress"
          />
        </div>
      );
    case "checking":
      return (
        <p
          className="flex items-center gap-1.5 text-xs text-muted-foreground"
          aria-live="polite"
        >
          <Loader2 className="h-3 w-3 animate-spin" />
          Checking the image…
        </p>
      );
    case "rejected":
      return (
        <p
          className="flex items-center gap-1.5 text-xs text-destructive"
          role="alert"
        >
          <AlertCircle className="h-3 w-3" />
          {progress.message}
        </p>
      );
  }
}
