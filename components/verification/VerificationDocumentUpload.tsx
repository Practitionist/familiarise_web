"use client";

import { useState, useCallback, useRef } from "react";
import { Button } from "@/components/ui/button";
import { Progress } from "@/components/ui/progress";
import { cn } from "@/utils/tailwind";
import {
  Upload,
  X,
  FileText,
  Image,
  Loader2,
  CheckCircle,
  AlertCircle,
} from "lucide-react";

export interface UploadedDocument {
  id?: string;
  fileName: string;
  originalName: string;
  fileSize: number;
  mimeType: string;
  fileUrl?: string;
  storagePath?: string;
  description?: string;
  status: "uploading" | "uploaded" | "error";
  progress?: number;
  error?: string;
  isOnboardingUpload?: boolean;
  /** The browser's id for a row the server has not issued one for yet. */
  clientRowId?: string;
}

let lastClientRowId = 0;
function nextClientRowId(): string {
  lastClientRowId += 1;
  return `row-${lastClientRowId}`;
}

/** A row's identity in the list: the server's id or path once uploaded, else the browser's. */
function rowKeyOf(doc: UploadedDocument): string {
  return doc.id ?? doc.storagePath ?? doc.clientRowId ?? doc.fileName;
}

/** A document that carries the server-issued id every write boundary requires. */
export type PersistedUploadedDocument = UploadedDocument & { id: string };

/**
 * Narrow a UI row to one the server will accept.
 *
 * `id` is optional on `UploadedDocument` because an in-flight row does not have
 * one yet, but a `uploading` or `error` row is not submittable either — only the
 * upload route can mint an id, and it does so on success. The onboarding schema
 * requires `id` (see `VerificationDocumentRefSchema`), so the status and the
 * presence of the id are asserted together here instead of being two independent
 * conditions a caller has to remember.
 *
 * Generic over the minimal shape so the settings resubmit flow, whose local
 * `VerificationDocument` is only `Pick<UploadedDocument, "status"> & { id? }`,
 * can share this instead of re-declaring an equivalent predicate (#1869).
 */
export function isPersistedDocument<
  T extends { id?: string; status: UploadedDocument["status"] },
>(doc: T): doc is T & { id: string } {
  return doc.status === "uploaded" && Boolean(doc.id);
}

interface VerificationDocumentUploadProps {
  documents: UploadedDocument[];
  onDocumentsChange: (documents: UploadedDocument[]) => void;
  /** Uploads one file, reporting the percent sent to storage. */
  onUpload: (
    file: File,
    onProgress: (percent: number) => void,
  ) => Promise<UploadedDocument>;
  onRemove?: (documentId: string) => Promise<void>;
  maxFiles?: number;
  maxSize?: number; // in bytes
  acceptedTypes?: string[];
  disabled?: boolean;
}

const DEFAULT_ACCEPTED_TYPES = [
  "image/png",
  "image/jpg",
  "image/jpeg",
  "image/webp",
  "application/pdf",
];

const DEFAULT_MAX_SIZE = 10 * 1024 * 1024; // 10MB

export function VerificationDocumentUpload({
  documents,
  onDocumentsChange,
  onUpload,
  onRemove,
  maxFiles = 5,
  maxSize = DEFAULT_MAX_SIZE,
  acceptedTypes = DEFAULT_ACCEPTED_TYPES,
  disabled = false,
}: VerificationDocumentUploadProps) {
  const [uploading, setUploading] = useState(false);
  const [dragActive, setDragActive] = useState(false);
  const fileInputRef = useRef<HTMLInputElement>(null);

  const handleFiles = useCallback(
    async (files: FileList | null) => {
      if (disabled || uploading || !files) return;

      // Check if we can add more files
      const remainingSlots = maxFiles - documents.length;
      const filesToUpload = Array.from(files).slice(0, remainingSlots);

      if (filesToUpload.length === 0) return;

      setUploading(true);

      for (const file of filesToUpload) {
        // Validate file type
        if (!acceptedTypes.includes(file.type)) {
          const errorDoc: UploadedDocument = {
            fileName: file.name,
            originalName: file.name,
            fileSize: file.size,
            mimeType: file.type,
            clientRowId: nextClientRowId(),
            status: "error",
            error: "Invalid file type",
          };
          onDocumentsChange([...documents, errorDoc]);
          continue;
        }

        // Validate file size
        if (file.size > maxSize) {
          const errorDoc: UploadedDocument = {
            fileName: file.name,
            originalName: file.name,
            fileSize: file.size,
            mimeType: file.type,
            clientRowId: nextClientRowId(),
            status: "error",
            error: `File too large (max ${formatFileSize(maxSize)})`,
          };
          onDocumentsChange([...documents, errorDoc]);
          continue;
        }

        // Add placeholder
        const placeholder: UploadedDocument = {
          fileName: file.name,
          originalName: file.name,
          fileSize: file.size,
          mimeType: file.type,
          clientRowId: nextClientRowId(),
          status: "uploading",
          progress: 0,
        };

        onDocumentsChange([...documents, placeholder]);

        try {
          const uploaded = await onUpload(file, (progress) =>
            onDocumentsChange([...documents, { ...placeholder, progress }]),
          );
          onDocumentsChange([
            ...documents.filter((d) => rowKeyOf(d) !== rowKeyOf(placeholder)),
            uploaded,
          ]);
        } catch (error) {
          const errorDoc: UploadedDocument = {
            ...placeholder,
            status: "error",
            error: error instanceof Error ? error.message : "Upload failed",
          };
          onDocumentsChange([
            ...documents.filter((d) => rowKeyOf(d) !== rowKeyOf(placeholder)),
            errorDoc,
          ]);
        }
      }

      setUploading(false);
      // Reset file input
      if (fileInputRef.current) {
        fileInputRef.current.value = "";
      }
    },
    [
      documents,
      onDocumentsChange,
      onUpload,
      maxFiles,
      maxSize,
      acceptedTypes,
      disabled,
      uploading,
    ],
  );

  const handleDrag = useCallback((e: React.DragEvent) => {
    e.preventDefault();
    e.stopPropagation();
    if (e.type === "dragenter" || e.type === "dragover") {
      setDragActive(true);
    } else if (e.type === "dragleave") {
      setDragActive(false);
    }
  }, []);

  const handleDrop = useCallback(
    (e: React.DragEvent) => {
      e.preventDefault();
      e.stopPropagation();
      setDragActive(false);
      handleFiles(e.dataTransfer.files);
    },
    [handleFiles],
  );

  const handleRemove = async (doc: UploadedDocument) => {
    if (doc.id && onRemove) {
      try {
        await onRemove(doc.id);
      } catch {
        // Still remove from UI even if API fails
      }
    }
    onDocumentsChange(documents.filter((d) => rowKeyOf(d) !== rowKeyOf(doc)));
  };

  const formatFileSize = (bytes: number) => {
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  };

  const getFileIcon = (mimeType: string) => {
    if (mimeType.startsWith("image/")) {
      return <Image className="w-5 h-5" />;
    }
    return <FileText className="w-5 h-5" />;
  };

  const canAddMore = documents.length < maxFiles && !disabled && !uploading;

  return (
    <div className="space-y-4">
      {/* Dropzone */}
      <div
        onDragEnter={handleDrag}
        onDragLeave={handleDrag}
        onDragOver={handleDrag}
        onDrop={handleDrop}
        onClick={() => canAddMore && fileInputRef.current?.click()}
        role="button"
        tabIndex={canAddMore ? 0 : -1}
        aria-disabled={!canAddMore}
        onKeyDown={(e) => {
          if (e.key !== "Enter" && e.key !== " ") return;
          e.preventDefault();
          if (canAddMore) fileInputRef.current?.click();
        }}
        className={cn(
          "border-2 border-dashed rounded-lg p-6 text-center transition-colors",
          "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
          canAddMore ? "cursor-pointer" : "cursor-not-allowed",
          dragActive
            ? "border-primary bg-primary/5"
            : "border-border hover:border-muted-foreground/40",
          !canAddMore && "opacity-50",
        )}
      >
        <input
          ref={fileInputRef}
          type="file"
          accept={acceptedTypes.join(",")}
          onChange={(e) => handleFiles(e.target.files)}
          className="hidden"
          multiple
          disabled={!canAddMore}
        />
        <Upload className="w-8 h-8 mx-auto mb-3 text-muted-foreground" />
        {dragActive ? (
          <p className="text-sm text-primary">Drop the files here...</p>
        ) : (
          <>
            <p className="text-sm text-muted-foreground">
              Drag & drop files here, or click to select
            </p>
            <p className="text-xs text-muted-foreground mt-1">
              PDF, PNG, JPG up to {formatFileSize(maxSize)} each (max {maxFiles}{" "}
              files)
            </p>
          </>
        )}
      </div>

      {/* Document List */}
      {documents.length > 0 && (
        <div className="space-y-2">
          {documents.map((doc) => (
            <div
              key={rowKeyOf(doc)}
              className={cn(
                "flex items-center gap-3 p-3 rounded-lg border",
                doc.status === "error"
                  ? "border-destructive/40 bg-destructive/10"
                  : "border-border bg-muted/50",
              )}
            >
              <div
                className={cn(
                  "flex-shrink-0",
                  doc.status === "error"
                    ? "text-destructive"
                    : "text-muted-foreground",
                )}
              >
                {doc.status === "uploading" ? (
                  <Loader2 className="w-5 h-5 animate-spin" />
                ) : doc.status === "error" ? (
                  <AlertCircle className="w-5 h-5" />
                ) : (
                  getFileIcon(doc.mimeType)
                )}
              </div>

              <div className="flex-1 min-w-0">
                <p className="text-sm font-medium truncate">
                  {doc.originalName}
                </p>
                <p className="text-xs text-muted-foreground">
                  {formatFileSize(doc.fileSize)}
                  {doc.status === "uploaded" && (
                    <span className="ml-2 text-success">
                      <CheckCircle className="w-3 h-3 inline mr-0.5" />
                      Uploaded
                    </span>
                  )}
                  {doc.status === "error" && (
                    <span className="ml-2 text-destructive">{doc.error}</span>
                  )}
                </p>
                {doc.status === "uploading" && doc.progress !== undefined && (
                  <Progress value={doc.progress} className="h-1 mt-1" />
                )}
              </div>

              <Button
                type="button"
                variant="ghost"
                size="icon"
                className="flex-shrink-0 h-8 w-8"
                onClick={(e) => {
                  e.stopPropagation();
                  handleRemove(doc);
                }}
                disabled={disabled}
              >
                <X className="w-4 h-4" />
              </Button>
            </div>
          ))}
        </div>
      )}

      {/* File count indicator */}
      {documents.length > 0 && (
        <p className="text-xs text-muted-foreground text-right">
          {documents.filter((d) => d.status === "uploaded").length} of{" "}
          {maxFiles} files uploaded
        </p>
      )}
    </div>
  );
}
