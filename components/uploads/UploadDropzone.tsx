"use client";

import { useId, useRef, useState } from "react";
import { UploadCloud } from "lucide-react";

import { cn } from "@/utils/tailwind";

/** Drop, click or press Enter on the focused picker to choose a file (or several); the hint names the accepted types and size cap. */
export function UploadDropzone({
  label,
  hint,
  accept,
  multiple = false,
  disabled = false,
  onFiles,
}: Readonly<{
  label: string;
  hint: string;
  accept: string;
  multiple?: boolean;
  disabled?: boolean;
  onFiles: (files: File[]) => void;
}>) {
  const inputId = useId();
  const hintId = useId();
  const inputRef = useRef<HTMLInputElement>(null);
  const [dragging, setDragging] = useState(false);

  const take = (list: FileList | null) => {
    const files = Array.from(list ?? []);
    const picked = multiple ? files : files.slice(0, 1);
    if (picked.length > 0 && !disabled) onFiles(picked);
    if (inputRef.current) inputRef.current.value = "";
  };

  return (
    <label
      htmlFor={inputId}
      onDragOver={(e) => {
        e.preventDefault();
        if (!disabled) setDragging(true);
      }}
      onDragLeave={() => setDragging(false)}
      onDrop={(e) => {
        e.preventDefault();
        setDragging(false);
        take(e.dataTransfer.files);
      }}
      className={cn(
        "flex cursor-pointer flex-col items-center justify-center gap-1 rounded-xl border border-dashed border-border bg-muted/30 px-4 py-6 text-center text-sm transition-colors hover:bg-muted/50 focus-within:ring-2 focus-within:ring-ring",
        dragging && "border-primary bg-primary/5",
        disabled && "cursor-not-allowed opacity-60 hover:bg-muted/30",
      )}
    >
      <UploadCloud className="h-5 w-5 text-muted-foreground" aria-hidden />
      <span className="font-medium text-foreground">{label}</span>
      <span id={hintId} className="text-xs text-muted-foreground">
        {hint}
      </span>
      <input
        ref={inputRef}
        id={inputId}
        type="file"
        accept={accept}
        multiple={multiple}
        disabled={disabled}
        aria-describedby={hintId}
        className="sr-only"
        onChange={(e) => take(e.target.files)}
      />
    </label>
  );
}
