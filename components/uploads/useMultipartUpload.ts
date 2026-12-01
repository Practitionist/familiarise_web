"use client";

import { useCallback, useEffect, useRef, useState } from "react";

import { friendlyFileError } from "@/lib/documents/file-errors";
import {
  bytesOf,
  cancelUpload,
  completeUpload,
  fingerprintLocalFile,
  openUpload,
  PermanentPartError,
  probeLocalFile,
  readUpload,
  sendMissingParts,
  UploadRequestError,
  verifyUpload,
} from "@/lib/storage/multipart-client";
import {
  UPLOAD_MAX_BYTES,
  UPLOAD_PART_SIZE_BYTES,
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
/** Cancel answers that mean the session can take nothing more, so the row may go. */
const CLOSED = new Set(["UPLOAD_CLOSED", "NOT_FOUND"]);

function failureOf(error: unknown): { message: string; retryable: boolean } {
  const code =
    error instanceof UploadRequestError ? error.code : "SERVER_ERROR";
  return {
    message: friendlyFileError(code).description,
    // R2 refused a part for good: sending the same bytes again cannot help.
    retryable: !(error instanceof PermanentPartError) && RETRYABLE.has(code),
  };
}

/** A session takes parts only of the file whose fingerprint it holds; one holding none cannot resume. */
const sameFile = (fingerprint: string, session: UploadSessionView) =>
  session.contentFingerprint !== null &&
  session.contentFingerprint === fingerprint;
const OTHER_FILE = friendlyFileError("UPLOAD_FILE_MISMATCH").description;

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
  const fingerprintRef = useRef<{
    file: File;
    partSizeBytes: number;
    value: string;
  } | null>(null);
  const [hasFile, setHasFile] = useState(false);
  /** Bumped by Retry after the reload's session read failed, to read it again. */
  const [restoreAttempt, setRestoreAttempt] = useState(0);
  const restoreFailed = useRef(false);
  const controllerRef = useRef<AbortController | null>(null);
  /** Cancels waiting for the server; while any is, nothing else may start on the row. */
  const cancelling = useRef(0);
  const onDoneRef = useRef(onDone);
  useEffect(() => {
    onDoneRef.current = onDone;
  }, [onDone]);
  // Leaving the page stops this tab's run; the server session stays for a later resume.
  useEffect(() => () => controllerRef.current?.abort(), []);

  const patch = useCallback(
    (next: Partial<UploadRowModel>) =>
      setRow((prev) => (prev ? { ...prev, ...next } : prev)),
    [],
  );

  /** Each picked file is read whole once per part size; `signal` stops the read. */
  const fingerprintOf = useCallback(
    async (file: File, partSizeBytes: number, signal: AbortSignal) => {
      const known = fingerprintRef.current;
      if (known?.file === file && known.partSizeBytes === partSizeBytes) {
        return known.value;
      }
      const value = await fingerprintLocalFile(file, partSizeBytes, signal);
      fingerprintRef.current = { file, partSizeBytes, value };
      return value;
    },
    [],
  );

  /** Another file than the session's: it stays resumable with the original, and Cancel aborts it and its parts. */
  const refuseOtherFile = useCallback((session: UploadSessionView) => {
    sessionRef.current = session;
    setRow({
      state: "resumable",
      name: session.originalName,
      sizeBytes: session.sizeBytes,
      uploadedBytes: bytesOf(session, session.uploadedPartNumbers),
      message: OTHER_FILE,
      retryable: true,
    });
  }, []);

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
        // The session is forgotten only once the server gives it back; until then Remove retries.
        const forget = () => {
          if (sessionRef.current?.id === session.id) sessionRef.current = null;
        };
        void cancelUpload(session.id).then(forget, (cancelError: unknown) => {
          if (
            cancelError instanceof UploadRequestError &&
            CLOSED.has(cancelError.code)
          ) {
            forget();
          }
        });
      }
    },
    [patch],
  );

  /** Completes and verifies; a run whose `signal` fired (pause, cancel, unmount) stops and writes nothing. */
  const finish = useCallback(
    async (session: UploadSessionView, signal: AbortSignal) => {
      patch({ state: "assembling", uploadedBytes: session.sizeBytes });
      if (session.status === "OPEN") await completeUpload(session.id);
      if (signal.aborted) return;
      patch({ state: "verifying" });
      for (let attempt = 1; ; attempt++) {
        try {
          const result = await verifyUpload(session.id);
          if (signal.aborted) return;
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
          if (signal.aborted) return;
        }
      }
    },
    [patch],
  );

  const drive = useCallback(
    async (session: UploadSessionView, file: File, fingerprint: string) => {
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
          contentFingerprint: fingerprint,
          onProgress: (uploadedBytes) => patch({ uploadedBytes }),
        });
        await finish(session, controller.signal);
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
        // A run this tab started meanwhile owns the row.
        const active = controllerRef.current;
        if (cancelled || (active && !active.signal.aborted)) return;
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
          const controller = new AbortController();
          controllerRef.current = controller;
          await finish(session, controller.signal).catch(fail);
        }
      })
      .catch((error: unknown) => {
        const active = controllerRef.current;
        if (cancelled || (active && !active.signal.aborted)) return;
        // The session could not be read: Retry reads it again.
        restoreFailed.current = true;
        setRow({
          state: "failed",
          name: "Unfinished upload",
          sizeBytes: 0,
          uploadedBytes: 0,
          ...failureOf(error),
        });
      });
    return () => {
      cancelled = true;
    };
  }, [liveUploadId, restoreAttempt, finish, fail]);

  const start = useCallback(
    async (file: File, attested: boolean) => {
      // Cancel aborts the check; a session opened after it is given back.
      const controller = new AbortController();
      controllerRef.current = controller;
      const { signal } = controller;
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
      if (signal.aborted) return;
      if (probe && !probe.ok) {
        patch({
          state: "rejected",
          message: uploadRejectCopy(probe.reason, probe.codec),
        });
        return;
      }
      let fingerprint: string;
      try {
        fingerprint = await fingerprintOf(file, UPLOAD_PART_SIZE_BYTES, signal);
      } catch (error) {
        if (!signal.aborted) fail(error);
        return;
      }
      if (signal.aborted) return;
      let session: UploadSessionView;
      try {
        session = await openUpload({
          occurrenceId,
          originalName: file.name,
          sizeBytes: file.size,
          attested,
          contentFingerprint: fingerprint,
        });
        if (signal.aborted) {
          const opened = session;
          void cancelUpload(opened.id).catch((error: unknown) => {
            if (error instanceof UploadRequestError && CLOSED.has(error.code)) {
              return;
            }
            // The server still holds it: show it paused, to cancel again, unless another run took the row.
            if (controllerRef.current !== controller || sessionRef.current) {
              return;
            }
            sessionRef.current = opened;
            setRow({
              state: "resumable",
              name: opened.originalName,
              sizeBytes: opened.sizeBytes,
              uploadedBytes: bytesOf(opened, opened.uploadedPartNumbers),
              ...failureOf(error),
            });
          });
          return;
        }
      } catch (error) {
        if (signal.aborted) return;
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
          if (!signal.aborted) fail(readError);
          return;
        }
        if (signal.aborted) return;
        if (!sameFile(fingerprint, session)) {
          refuseOtherFile(session);
          return;
        }
        // R2 already holds the whole file: only verify is left.
        if (session.status === "ASSEMBLED") {
          sessionRef.current = session;
          fileRef.current = file;
          setHasFile(true);
          await finish(session, signal).catch(fail);
          return;
        }
      }
      await drive(session, file, fingerprint);
    },
    [drive, fail, finish, fingerprintOf, occurrenceId, patch, refuseOtherFile],
  );

  /**
   * Resumes from R2's part list; after a reload the host picks the same file again.
   * Without the file, a session past OPEN goes on to verify, and an OPEN one waits for the file.
   */
  const resume = useCallback(
    async (picked?: File) => {
      const known = sessionRef.current;
      const file = picked ?? fileRef.current;
      // A cancel waiting for the server owns the row until it answers.
      if (!known || cancelling.current > 0) return;
      // Cancel aborts the check and gives the session back itself.
      const controller = new AbortController();
      controllerRef.current = controller;
      const { signal } = controller;
      patch({ state: "checking", message: null });
      try {
        if (!file) {
          const session = await readUpload(known.id);
          if (signal.aborted) return;
          sessionRef.current = session;
          if (session.status === "OPEN") patch({ state: "resumable" });
          else await finish(session, signal);
          return;
        }
        const fingerprint = await fingerprintOf(
          file,
          known.partSizeBytes,
          signal,
        );
        if (signal.aborted) return;
        if (!sameFile(fingerprint, known)) {
          refuseOtherFile(known);
          return;
        }
        const session = await readUpload(known.id);
        if (signal.aborted) return;
        // Only an OPEN session takes parts; any other goes to verify, which answers its outcome.
        if (session.status !== "OPEN") {
          await finish(session, signal);
          return;
        }
        await drive(session, file, fingerprint);
      } catch (error) {
        if (!signal.aborted) fail(error);
      }
    },
    [drive, fail, finish, fingerprintOf, patch, refuseOtherFile],
  );

  const pause = useCallback(() => {
    controllerRef.current?.abort();
    patch({ state: "resumable" });
  }, [patch]);

  /** The row goes once the server confirms; a failed cancel keeps the session paused, to cancel again. */
  const cancel = useCallback(async () => {
    controllerRef.current?.abort();
    const session = sessionRef.current;
    if (session) {
      cancelling.current += 1;
      try {
        await cancelUpload(session.id);
      } catch (error) {
        const closed =
          error instanceof UploadRequestError && CLOSED.has(error.code);
        if (!closed) {
          if (sessionRef.current?.id === session.id) {
            patch({ state: "resumable", ...failureOf(error) });
          }
          return;
        }
      } finally {
        cancelling.current -= 1;
      }
    }
    // A newer upload took the row while this cancel waited.
    if (sessionRef.current?.id !== session?.id) return;
    sessionRef.current = null;
    fileRef.current = null;
    setHasFile(false);
    setRow(null);
  }, [patch]);

  const remove = useCallback(() => {
    sessionRef.current = null;
    fileRef.current = null;
    setHasFile(false);
    setRow(null);
  }, []);

  /** A failed row resumes its session; one that never opened starts over. */
  const retry = useCallback(async () => {
    if (sessionRef.current) {
      await resume();
    } else if (restoreFailed.current) {
      restoreFailed.current = false;
      patch({ state: "checking", message: null });
      setRestoreAttempt((n) => n + 1);
    } else {
      remove();
    }
  }, [patch, remove, resume]);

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
