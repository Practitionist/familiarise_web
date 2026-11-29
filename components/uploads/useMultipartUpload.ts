"use client";

import { useCallback, useEffect, useRef, useState } from "react";

import { friendlyFileError } from "@/lib/documents/file-errors";
import {
  bytesOf,
  cancelUpload,
  completeUpload,
  readUpload,
  sendMissingParts,
  UploadRejectedError,
  UploadRequestError,
  type OpenedUpload,
} from "@/lib/storage/multipart-client";
import type { UploadSessionView } from "@/lib/storage/multipart-contract";

/** The one row state set every uploader shows. */
type UploadRowState =
  | "queued"
  | "checking"
  | "uploading"
  | "resumable"
  | "assembling"
  | "verifying"
  | "failed"
  | "rejected"
  | "done";

export interface UploadRowModel {
  state: UploadRowState;
  name: string;
  sizeBytes: number;
  uploadedBytes: number;
  /** The error, or the rejection's reason and fix. */
  message: string | null;
  /** Whether Retry can help a failed row. */
  retryable: boolean;
}

/** The server's verdict on an assembled file. */
export type UploadVerdict =
  { status: "done" } | { status: "rejected"; message: string };

const RETRYABLE = new Set([
  "NETWORK",
  "SERVER_ERROR",
  "STORAGE_UNAVAILABLE",
  "RATE_LIMITED",
  "UPLOAD_INCOMPLETE",
]);
const VERIFY_ATTEMPTS = 3;

function failureOf(error: unknown): { message: string; retryable: boolean } {
  const code =
    error instanceof UploadRequestError ? error.code : "SERVER_ERROR";
  return {
    message: friendlyFileError(code).description,
    retryable: RETRYABLE.has(code),
  };
}

const sameFile = (file: File, session: UploadSessionView) =>
  file.size === session.sizeBytes && file.name === session.originalName;

/**
 * Drives one multipart upload through its row states. The session is
 * server-side, so a reload finds it again (`livePath`) and shows it resumable.
 * Each consumer supplies how a session opens (`start`) and how the server
 * judges the assembled file (`verify`).
 */
export function useMultipartUpload(opts: {
  /** The session routes of the uploader's own live upload, if any. */
  livePath: string | null;
  verify: (path: string) => Promise<UploadVerdict>;
  onDone: () => void;
}) {
  const { livePath, verify, onDone } = opts;
  const [row, setRow] = useState<UploadRowModel | null>(null);
  const openedRef = useRef<OpenedUpload | null>(null);
  const fileRef = useRef<File | null>(null);
  const [hasFile, setHasFile] = useState(false);
  const controllerRef = useRef<AbortController | null>(null);
  const onDoneRef = useRef(onDone);
  const verifyRef = useRef(verify);
  useEffect(() => {
    onDoneRef.current = onDone;
    verifyRef.current = verify;
  }, [onDone, verify]);

  const patch = useCallback(
    (next: Partial<UploadRowModel>) =>
      setRow((prev) => (prev ? { ...prev, ...next } : prev)),
    [],
  );

  const fail = useCallback(
    (error: unknown) => {
      if (error instanceof UploadRejectedError) {
        patch({ state: "rejected", message: error.message, retryable: false });
        return;
      }
      patch({ state: "failed", ...failureOf(error) });
      // An expired session still holds its live slot: give it back so a new upload can start.
      const opened = openedRef.current;
      if (
        opened &&
        error instanceof UploadRequestError &&
        error.code === "UPLOAD_EXPIRED"
      ) {
        openedRef.current = null;
        void cancelUpload(opened.path).catch(() => undefined);
      }
    },
    [patch],
  );

  const finish = useCallback(
    async ({ path, session }: OpenedUpload) => {
      patch({ state: "assembling", uploadedBytes: session.sizeBytes });
      if (session.status === "OPEN") await completeUpload(path);
      patch({ state: "verifying" });
      for (let attempt = 1; ; attempt++) {
        try {
          const verdict = await verifyRef.current(path);
          if (verdict.status === "done") {
            patch({ state: "done", message: null });
            onDoneRef.current();
          } else {
            patch({
              state: "rejected",
              message: verdict.message,
              retryable: false,
            });
          }
          return;
        } catch (error) {
          const retry =
            error instanceof UploadRequestError &&
            RETRYABLE.has(error.code) &&
            attempt < VERIFY_ATTEMPTS;
          if (!retry) throw error;
          await new Promise((r) => setTimeout(r, 2_000 * attempt));
        }
      }
    },
    [patch],
  );

  const drive = useCallback(
    async (opened: OpenedUpload, file: File) => {
      openedRef.current = opened;
      fileRef.current = file;
      setHasFile(true);
      const controller = new AbortController();
      controllerRef.current = controller;
      const { session } = opened;
      patch({
        state: "uploading",
        message: null,
        uploadedBytes: bytesOf(session, session.uploadedPartNumbers),
      });
      try {
        await sendMissingParts(opened.path, session, file, {
          signal: controller.signal,
          onProgress: (uploadedBytes) => patch({ uploadedBytes }),
        });
        await finish(opened);
      } catch (error) {
        // A pause or cancel already set the row.
        if (controller.signal.aborted) return;
        fail(error);
      }
    },
    [fail, finish, patch],
  );

  useEffect(() => {
    if (!livePath) return;
    let cancelled = false;
    void readUpload(livePath)
      .then(async (session) => {
        if (cancelled) return;
        openedRef.current = { path: livePath, session };
        const base = {
          name: session.originalName,
          sizeBytes: session.sizeBytes,
          uploadedBytes: bytesOf(session, session.uploadedPartNumbers),
          message: null,
          retryable: true,
        };
        if (session.status === "OPEN") {
          setRow({ ...base, state: "resumable" });
        } else if (session.status === "ASSEMBLED") {
          setRow({ ...base, state: "verifying" });
          await finish({ path: livePath, session }).catch(fail);
        }
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [livePath, finish, fail]);

  /** Checks and opens through `open` (which may throw `UploadRejectedError`), then sends the parts. */
  const start = useCallback(
    async (file: File, open: (file: File) => Promise<OpenedUpload>) => {
      setRow({
        state: "checking",
        name: file.name,
        sizeBytes: file.size,
        uploadedBytes: 0,
        message: null,
        retryable: false,
      });
      let opened: OpenedUpload;
      try {
        opened = await open(file);
      } catch (error) {
        fail(error);
        return;
      }
      await drive(opened, file);
    },
    [drive, fail],
  );

  /** Resumes from R2's part list; after a reload the uploader picks the same file again. */
  const resume = useCallback(
    async (picked?: File) => {
      const known = openedRef.current;
      const file = picked ?? fileRef.current;
      if (!known || !file) return;
      if (!sameFile(file, known.session)) {
        patch({
          state: "failed",
          message: `Choose ${known.session.originalName} to resume this upload.`,
          retryable: true,
        });
        return;
      }
      try {
        const session = await readUpload(known.path);
        const opened = { path: known.path, session };
        if (session.status === "ASSEMBLED") {
          openedRef.current = opened;
          await finish(opened);
          return;
        }
        await drive(opened, file);
      } catch (error) {
        fail(error);
      }
    },
    [drive, fail, finish, patch],
  );

  const pause = useCallback(() => {
    controllerRef.current?.abort();
    patch({ state: "resumable" });
  }, [patch]);

  const cancel = useCallback(async () => {
    controllerRef.current?.abort();
    const opened = openedRef.current;
    if (opened) await cancelUpload(opened.path).catch(() => undefined);
    openedRef.current = null;
    fileRef.current = null;
    setHasFile(false);
    setRow(null);
  }, []);

  const remove = useCallback(() => {
    openedRef.current = null;
    fileRef.current = null;
    setHasFile(false);
    setRow(null);
  }, []);

  /** A failed row resumes its session; one that never opened starts over. */
  const retry = useCallback(async () => {
    if (openedRef.current) await resume();
    else remove();
  }, [remove, resume]);

  return {
    row,
    /** Whether Resume can go on without the uploader choosing the file again. */
    hasFile,
    start,
    resume,
    retry,
    pause,
    cancel,
    remove,
  };
}
