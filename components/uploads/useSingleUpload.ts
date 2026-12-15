"use client";

import { useCallback, useRef, useState } from "react";

import type { UploadRowModel } from "./useMultipartUpload";

/** What one single-PUT upload reports while it runs. */
export type SingleUploadProgress =
  { state: "checking" | "verifying" } | { state: "uploading"; percent: number };

/** A refusal: retryable ones show Retry, the rest show the reason and the fix. */
export interface SingleUploadFailure {
  message: string;
  retryable: boolean;
}

/**
 * Drives one single-PUT upload through the upload kit's row states (checking,
 * uploading with percent, verifying, failed with retry, rejected, done).
 */
export function useSingleUpload<T>(opts: {
  upload: (
    file: File,
    progress: (progress: SingleUploadProgress) => void,
  ) => Promise<T>;
  classify: (error: unknown) => SingleUploadFailure;
  onDone: (result: T) => void;
}) {
  const { upload, classify, onDone } = opts;
  const [row, setRow] = useState<UploadRowModel | null>(null);
  const fileRef = useRef<File | null>(null);

  const start = useCallback(
    async (file: File) => {
      fileRef.current = file;
      const base = {
        name: file.name,
        sizeBytes: file.size,
        uploadedBytes: 0,
        message: null,
        retryable: false,
      };
      setRow({ ...base, state: "checking" });
      try {
        const result = await upload(file, (progress) =>
          setRow({
            ...base,
            state: progress.state,
            uploadedBytes:
              progress.state === "uploading"
                ? Math.round((file.size * progress.percent) / 100)
                : file.size,
          }),
        );
        setRow({ ...base, state: "done", uploadedBytes: file.size });
        onDone(result);
      } catch (error) {
        const failure = classify(error);
        setRow({
          ...base,
          state: failure.retryable ? "failed" : "rejected",
          message: failure.message,
          retryable: failure.retryable,
        });
      }
    },
    [upload, classify, onDone],
  );

  const retry = useCallback(() => {
    if (fileRef.current) void start(fileRef.current);
  }, [start]);

  const clear = useCallback(() => {
    fileRef.current = null;
    setRow(null);
  }, []);

  const busy =
    row?.state === "checking" ||
    row?.state === "uploading" ||
    row?.state === "verifying";

  return { row, busy, start, retry, clear };
}
