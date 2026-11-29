"use client";

import { useCallback, useEffect, useRef, useState } from "react";

import { friendlyFileError } from "@/lib/documents/file-errors";
import {
  bytesOf,
  cancelUpload,
  completeUpload,
  openUpload,
  probeLocalFile,
  readUpload,
  sendMissingParts,
  UploadRequestError,
  verifyUpload,
} from "@/lib/storage/multipart-client";
import {
  UPLOAD_MAX_BYTES,
  uploadRejectCopy,
  type UploadSessionView,
} from "@/lib/stream/recording-upload-contract";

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
 * Drives one session-recording upload through its row states. The session is
 * server-side, so a reload finds it again (`liveUploadId`) and shows it resumable.
 */
export function useMultipartUpload(opts: {
  occurrenceId: string;
  liveUploadId: string | null;
  onDone: (recordingId: string) => void;
}) {
  const { occurrenceId, liveUploadId, onDone } = opts;
  const [row, setRow] = useState<UploadRowModel | null>(null);
  const sessionRef = useRef<UploadSessionView | null>(null);
  const fileRef = useRef<File | null>(null);
  const [hasFile, setHasFile] = useState(false);
  const controllerRef = useRef<AbortController | null>(null);
  const onDoneRef = useRef(onDone);
  useEffect(() => {
    onDoneRef.current = onDone;
  }, [onDone]);

  const patch = useCallback(
    (next: Partial<UploadRowModel>) =>
      setRow((prev) => (prev ? { ...prev, ...next } : prev)),
    [],
  );

  const fail = useCallback(
    (error: unknown) => {
      patch({ state: "failed", ...failureOf(error) });
      // An expired session still holds the session's one live slot: give it back so a new upload can start.
      const session = sessionRef.current;
      if (
        session &&
        error instanceof UploadRequestError &&
        error.code === "UPLOAD_EXPIRED"
      ) {
        sessionRef.current = null;
        void cancelUpload(session.id).catch(() => undefined);
      }
    },
    [patch],
  );

  const finish = useCallback(
    async (session: UploadSessionView) => {
      patch({ state: "assembling", uploadedBytes: session.sizeBytes });
      if (session.status === "OPEN") await completeUpload(session.id);
      patch({ state: "verifying" });
      for (let attempt = 1; ; attempt++) {
        try {
          const result = await verifyUpload(session.id);
          if (result.status === "DONE") {
            patch({ state: "done", message: null });
            onDoneRef.current(result.recordingId);
          } else {
            patch({
              state: "rejected",
              message: uploadRejectCopy(result.reason),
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
    async (session: UploadSessionView, file: File) => {
      sessionRef.current = session;
      fileRef.current = file;
      setHasFile(true);
      const controller = new AbortController();
      controllerRef.current = controller;
      patch({
        state: "uploading",
        message: null,
        uploadedBytes: bytesOf(session, session.uploadedPartNumbers),
      });
      try {
        await sendMissingParts(session, file, {
          signal: controller.signal,
          onProgress: (uploadedBytes) => patch({ uploadedBytes }),
        });
        await finish(session);
      } catch (error) {
        // A pause or cancel already set the row.
        if (controller.signal.aborted) return;
        fail(error);
      }
    },
    [fail, finish, patch],
  );

  useEffect(() => {
    if (!liveUploadId) return;
    let cancelled = false;
    void readUpload(liveUploadId)
      .then(async (session) => {
        if (cancelled) return;
        sessionRef.current = session;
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
          await finish(session).catch(fail);
        }
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [liveUploadId, finish, fail]);

  const start = useCallback(
    async (file: File, attested: boolean) => {
      setRow({
        state: "checking",
        name: file.name,
        sizeBytes: file.size,
        uploadedBytes: 0,
        message: null,
        retryable: false,
      });
      if (file.size > UPLOAD_MAX_BYTES) {
        patch({
          state: "rejected",
          message:
            "This file is over 2 GB. Export a shorter or smaller H.264 MP4.",
        });
        return;
      }
      const probe = await probeLocalFile(file).catch(() => null);
      if (probe && !probe.ok) {
        patch({
          state: "rejected",
          message: uploadRejectCopy(probe.reason, probe.codec),
        });
        return;
      }
      let session: UploadSessionView;
      try {
        session = await openUpload({
          occurrenceId,
          originalName: file.name,
          sizeBytes: file.size,
          attested,
        });
      } catch (error) {
        const own =
          error instanceof UploadRequestError &&
          error.code === "UPLOAD_IN_PROGRESS" &&
          typeof error.fields.uploadId === "string"
            ? error.fields.uploadId
            : null;
        if (!own) {
          fail(error);
          return;
        }
        try {
          session = await readUpload(own);
        } catch (readError) {
          fail(readError);
          return;
        }
        if (!sameFile(file, session)) {
          fail(error);
          return;
        }
      }
      await drive(session, file);
    },
    [drive, fail, occurrenceId, patch],
  );

  /** Resumes from R2's part list; after a reload the host picks the same file again. */
  const resume = useCallback(
    async (picked?: File) => {
      const known = sessionRef.current;
      const file = picked ?? fileRef.current;
      if (!known || !file) return;
      if (!sameFile(file, known)) {
        patch({
          state: "failed",
          message: `Choose ${known.originalName} to resume this upload.`,
          retryable: true,
        });
        return;
      }
      try {
        const session = await readUpload(known.id);
        if (session.status === "ASSEMBLED") {
          await finish(session);
          return;
        }
        await drive(session, file);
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
    const session = sessionRef.current;
    if (session) await cancelUpload(session.id).catch(() => undefined);
    sessionRef.current = null;
    fileRef.current = null;
    setHasFile(false);
    setRow(null);
  }, []);

  const remove = useCallback(() => {
    sessionRef.current = null;
    fileRef.current = null;
    setHasFile(false);
    setRow(null);
  }, []);

  /** A failed row resumes its session; one that never opened starts over. */
  const retry = useCallback(async () => {
    if (sessionRef.current) await resume();
    else remove();
  }, [remove, resume]);

  return {
    row,
    /** Whether Resume can go on without the host choosing the file again. */
    hasFile,
    start,
    resume,
    retry,
    pause,
    cancel,
    remove,
  };
}
