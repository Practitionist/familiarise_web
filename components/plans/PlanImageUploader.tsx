"use client";

import { useEffect, useRef, useState, useCallback } from "react";
import Image from "next/image";
import { ImageIcon, X, Upload } from "lucide-react";
import { Button } from "@/components/ui/button";
import { useToast } from "@/hooks/use-toast";
import { cn } from "@/utils/tailwind";
import { ApiResponseError, errorMessageFromBody } from "@/lib/fetch-helpers";
import { ImageUploadStatus } from "@/components/uploads/ImageUploadStatus";
import {
  uploadImage,
  type ImageUploadProgress,
} from "@/lib/storage/image-upload-client";
import {
  checkImageFile,
  imageAcceptAttr,
  imageUploadErrorMessage,
  type PlanImageType,
} from "@/lib/storage/image-upload-policy";

/** A cover-image change held in the editor until the offering is saved. */
export type StagedPlanImage =
  { kind: "upload"; file: File } | { kind: "remove" };

interface IPlanImageUploaderProps {
  currentImageUrl?: string | null;
  staged: StagedPlanImage | null;
  onStage: (change: StagedPlanImage | null) => void;
  /** Where the last save's upload got to, if it is uploading or was refused. */
  progress?: ImageUploadProgress | null;
  className?: string;
}

/** Writes a staged change: an upload through the image routes, a removal through /api/plans/image. */
export async function commitPlanImage(
  planType: PlanImageType,
  planId: string,
  change: StagedPlanImage,
  onProgress: (progress: ImageUploadProgress | null) => void = () => {},
): Promise<void> {
  if (change.kind === "upload") {
    await uploadImage(
      { target: "PLAN_COVER", planType, planId },
      change.file,
      onProgress,
    );
    onProgress(null);
    return;
  }
  const response = await fetch("/api/plans/image", {
    method: "DELETE",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ planType, planId }),
  });
  if (!response.ok) {
    const body: unknown = await response.json().catch(() => null);
    // The status rides along so a 4xx reads as the server's answer, not a fault.
    throw new ApiResponseError(
      errorMessageFromBody(body, "Couldn't update the cover image"),
      { status: response.status, body },
    );
  }
}

export function PlanImageUploader({
  currentImageUrl,
  staged,
  onStage,
  progress = null,
  className,
}: Readonly<IPlanImageUploaderProps>) {
  const [previewUrl, setPreviewUrl] = useState<string | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const { toast } = useToast();

  // Each preview URL is revoked when it is replaced and on unmount.
  useEffect(
    () => () => {
      if (previewUrl) URL.revokeObjectURL(previewUrl);
    },
    [previewUrl],
  );

  const replacePreview = useCallback((file: File | null) => {
    setPreviewUrl(file ? URL.createObjectURL(file) : null);
  }, []);

  let displayImage = currentImageUrl ?? null;
  if (staged?.kind === "upload") displayImage = previewUrl;
  if (staged?.kind === "remove") displayImage = null;

  const handleFileSelect = useCallback(
    (event: React.ChangeEvent<HTMLInputElement>) => {
      const file = event.target.files?.[0];
      event.target.value = "";
      if (!file) return;

      const refused = checkImageFile("PLAN_COVER", file);
      if (refused) {
        toast({
          title: "Can't use this image",
          description: imageUploadErrorMessage(refused, "PLAN_COVER"),
          variant: "destructive",
        });
        return;
      }

      replacePreview(file);
      onStage({ kind: "upload", file });
    },
    [toast, onStage, replacePreview],
  );

  // Removing a not-yet-saved pick just drops it; removing the saved image is staged.
  const handleRemove = useCallback(() => {
    const pickedOnly = staged?.kind === "upload" || !currentImageUrl;
    replacePreview(null);
    onStage(pickedOnly ? null : { kind: "remove" });
  }, [staged, currentImageUrl, onStage, replacePreview]);

  return (
    <div className={cn("space-y-3", className)}>
      {/* Cover Image Preview */}
      <div className="relative w-full h-40 bg-zinc-100 dark:bg-zinc-800 rounded-lg overflow-hidden border border-zinc-200 dark:border-zinc-700">
        {displayImage ? (
          <Image
            src={displayImage}
            alt="Plan cover image"
            fill
            className="object-cover"
            sizes="(max-width: 768px) 100vw, 600px"
          />
        ) : (
          <div className="absolute inset-0 flex items-center justify-center">
            <div className="text-center text-zinc-400 dark:text-zinc-600">
              <ImageIcon className="w-8 h-8 mx-auto mb-2" />
              <p className="text-xs">No cover image</p>
            </div>
          </div>
        )}
      </div>

      {/* Controls */}
      <div className="flex gap-2">
        <Button
          type="button"
          variant="secondary"
          size="sm"
          onClick={() => fileInputRef.current?.click()}
        >
          <Upload className="w-4 h-4 mr-2" />
          {displayImage ? "Change" : "Upload"}
        </Button>

        {displayImage && (
          <Button
            type="button"
            variant="destructive"
            size="sm"
            onClick={handleRemove}
          >
            <X className="w-4 h-4 mr-2" />
            Remove
          </Button>
        )}
      </div>

      <p className="text-xs text-zinc-500">
        Cover image, max 5MB. JPEG, PNG, or WebP.
        {staged && " Saved when you save the offering."}
      </p>
      <ImageUploadStatus progress={progress} />

      {/* Hidden file input */}
      <input
        ref={fileInputRef}
        type="file"
        accept={imageAcceptAttr("PLAN_COVER")}
        onChange={handleFileSelect}
        className="hidden"
        aria-label="Upload plan cover image"
      />
    </div>
  );
}
