"use client";

import { useId, useState } from "react";

import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { FieldError } from "@/components/ui/field-error";
import { Progress } from "@/components/ui/progress";
import { UploadDropzone } from "@/components/uploads/UploadDropzone";
import {
  BLOG_FILE_ACCEPT,
  MAX_IMAGES,
  type BlogFileView,
} from "@/lib/blog-submissions/contract";
import { fileProblem } from "@/lib/blog-submissions/form";
import { uploadBlogFile } from "@/lib/blog-submissions/upload-client";
import { formatFileSize } from "@/lib/documents/document-utils";

const COPY = {
  ARTICLE: {
    legend: "Article file",
    drop: "Choose your article",
    hint: ".docx or .md, up to 10 MB. Choose one.",
  },
  IMAGE: {
    legend: `Images (optional, up to ${MAX_IMAGES})`,
    drop: "Add images",
    hint: "JPG, PNG or WebP, up to 5 MB each.",
  },
} as const;

/** Uploads one kind of file and picks which of the uploaded ones go with this version. */
export function FilePicker({
  kind,
  files,
  selected,
  onSelect,
  onUploaded,
  onRemove,
  onBusyChange,
  error,
}: Readonly<{
  kind: BlogFileView["kind"];
  files: BlogFileView[];
  selected: string[];
  onSelect: (ids: string[]) => void;
  /** Resolves once the new file is in `files`. */
  onUploaded: (file: BlogFileView) => Promise<void>;
  /** Only a file that was never submitted can be removed. */
  onRemove: (file: BlogFileView) => Promise<void>;
  onBusyChange: (busy: boolean) => void;
  error?: string;
}>) {
  const single = kind === "ARTICLE";
  const [progress, setProgress] = useState<{
    name: string;
    percent: number;
  } | null>(null);
  const [problems, setProblems] = useState<string[]>([]);
  const errorId = useId();
  const full = !single && selected.length >= MAX_IMAGES;

  const upload = async (picked: File[]) => {
    setProblems([]);
    onBusyChange(true);
    const failed: string[] = [];
    let chosen = selected;
    for (const file of picked) {
      const problem = fileProblem(kind, file);
      if (problem) {
        failed.push(problem);
        continue;
      }
      setProgress({ name: file.name, percent: 0 });
      try {
        const saved = await uploadBlogFile(kind, file, (percent) =>
          setProgress({ name: file.name, percent }),
        );
        await onUploaded(saved);
        chosen = single
          ? [saved.id]
          : [...chosen, saved.id].slice(0, MAX_IMAGES);
        onSelect(chosen);
      } catch (cause) {
        const why = cause instanceof Error ? cause.message : "Upload failed";
        failed.push(`${file.name}: ${why}`);
      }
    }
    setProgress(null);
    setProblems(failed);
    onBusyChange(false);
  };

  const toggle = (id: string, on: boolean) => {
    if (!on) return onSelect(selected.filter((entry) => entry !== id));
    onSelect(single ? [id] : [...selected, id]);
  };

  const remove = async (file: BlogFileView) => {
    setProblems([]);
    try {
      await onRemove(file);
      onSelect(selected.filter((entry) => entry !== file.id));
    } catch (cause) {
      setProblems([
        cause instanceof Error ? cause.message : "The file was not removed.",
      ]);
    }
  };

  return (
    <fieldset
      className="min-w-0 space-y-2"
      aria-describedby={error ? errorId : undefined}
    >
      <legend className="mb-2 text-sm font-medium">{COPY[kind].legend}</legend>
      {files.length > 0 && (
        <ul className="space-y-1.5">
          {files.map((file) => {
            const checked = selected.includes(file.id);
            return (
              <li
                key={file.id}
                className="flex items-center gap-3 rounded-lg border border-border px-3 py-2 text-sm"
              >
                <Checkbox
                  id={`file-${file.id}`}
                  checked={checked}
                  disabled={!checked && full}
                  onCheckedChange={(value) => toggle(file.id, value === true)}
                />
                <label
                  htmlFor={`file-${file.id}`}
                  className="min-w-0 flex-1 break-words"
                >
                  {file.originalName}{" "}
                  <span className="text-xs text-muted-foreground">
                    {formatFileSize(file.fileSize)}
                  </span>
                </label>
                {file.round === null && (
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    aria-label={`Remove ${file.originalName}`}
                    onClick={() => void remove(file)}
                  >
                    Remove
                  </Button>
                )}
              </li>
            );
          })}
        </ul>
      )}
      <UploadDropzone
        label={COPY[kind].drop}
        hint={COPY[kind].hint}
        accept={BLOG_FILE_ACCEPT[kind]}
        multiple={!single}
        disabled={progress !== null}
        onFiles={(picked) => void upload(picked)}
      />
      {progress && (
        <div className="space-y-1">
          <Progress
            value={progress.percent}
            aria-label={`Upload progress for ${progress.name}`}
            className="h-1.5"
          />
          <p role="status" className="text-xs text-muted-foreground">
            Uploading {progress.name}: {progress.percent}%
          </p>
        </div>
      )}
      {problems.map((problem) => (
        <p key={problem} role="alert" className="text-sm text-destructive">
          {problem}
        </p>
      ))}
      <FieldError id={errorId} message={error} />
    </fieldset>
  );
}
