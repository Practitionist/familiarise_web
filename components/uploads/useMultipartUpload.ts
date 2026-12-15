"use client";

import { useCallback, useEffect, useRef, useState } from "react";

import { friendlyFileError } from "@/lib/documents/file-errors";
import {
  bytesOf,
  cancelUpload,
  completeUpload,
  fingerprintLocalFile,
  PermanentPartError,
  readUpload,
  sameUploadFile,
  sendMissingParts,
  UploadRejectedError,
  UploadRequestError,
  type OpenedUpload,
} from "@/lib/storage/multipart-client";
import { UPLOAD_PART_SIZE_BYTES } from "@/lib/storage/multipart-contract";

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
  /** While checking: the local file is being read whole, not only the server's session. */
  readingFile?: boolean;
}

/** What a consumer's `open` answers: `joined` when it found the uploader's own live session instead of opening one. */
export interface StartedUpload extends OpenedUpload {
  joined: boolean;
}

/** Opens the session for a file that passed its local checks, given its fingerprint. */
export type OpenUpload = (contentFingerprint: string) => Promise<StartedUpload>;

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

const OTHER_FILE = friendlyFileError("UPLOAD_FILE_MISMATCH").description;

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
  const verifyRef = useRef(verify);
  useEffect(() => {
    onDoneRef.current = onDone;
    verifyRef.current = verify;
  }, [onDone, verify]);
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
  const refuseOtherFile = useCallback((opened: OpenedUpload) => {
    openedRef.current = opened;
    const { session } = opened;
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
        // The session is forgotten only once the server gives it back; until then Remove retries.
        const forget = () => {
          if (openedRef.current?.path === opened.path) {
            openedRef.current = null;
          }
        };
        void cancelUpload(opened.path).then(forget, (cancelError: unknown) => {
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
    async ({ path, session }: OpenedUpload, signal: AbortSignal) => {
      patch({ state: "assembling", uploadedBytes: session.sizeBytes });
      if (session.status === "OPEN") await completeUpload(path);
      if (signal.aborted) return;
      patch({ state: "verifying" });
      for (let attempt = 1; ; attempt++) {
        try {
          const verdict = await verifyRef.current(path);
          if (signal.aborted) return;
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
          if (signal.aborted) return;
        }
      }
    },
    [patch],
  );

  const drive = useCallback(
    async (opened: OpenedUpload, file: File, fingerprint: string) => {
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
          contentFingerprint: fingerprint,
          onProgress: (uploadedBytes) => patch({ uploadedBytes }),
        });
        await finish(opened, controller.signal);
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
        // A run this tab started meanwhile owns the row.
        const active = controllerRef.current;
        if (cancelled || (active && !active.signal.aborted)) return;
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
          const controller = new AbortController();
          controllerRef.current = controller;
          await finish({ path: livePath, session }, controller.signal).catch(
            fail,
          );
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
  }, [livePath, restoreAttempt, finish, fail]);

  /**
   * Runs `check`'s local refusals (it may throw `UploadRejectedError`) before the file is read
   * for its fingerprint, opens through the `OpenUpload` it answers, then sends the parts;
   * a session found for another file is refused, not resumed.
   */
  const start = useCallback(
    async (file: File, check: (file: File) => Promise<OpenUpload>) => {
      // Cancel aborts the check; a session this start opened after it is given back.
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
        readingFile: true,
      });
      let fingerprint: string;
      let opened: StartedUpload;
      try {
        const open = await check(file);
        if (signal.aborted) return;
        fingerprint = await fingerprintOf(file, UPLOAD_PART_SIZE_BYTES, signal);
        if (signal.aborted) return;
        opened = await open(fingerprint);
      } catch (error) {
        if (!signal.aborted) fail(error);
        return;
      }
      if (signal.aborted) {
        if (!opened.joined) {
          const given = opened;
          void cancelUpload(given.path).catch((error: unknown) => {
            if (error instanceof UploadRequestError && CLOSED.has(error.code)) {
              return;
            }
            // The server still holds it: show it paused, to cancel again, unless another run took the row.
            if (controllerRef.current !== controller || openedRef.current) {
              return;
            }
            openedRef.current = given;
            const { session } = given;
            setRow({
              state: "resumable",
              name: session.originalName,
              sizeBytes: session.sizeBytes,
              uploadedBytes: bytesOf(session, session.uploadedPartNumbers),
              ...failureOf(error),
            });
          });
        }
        return;
      }
      if (!sameUploadFile(fingerprint, opened.session)) {
        refuseOtherFile(opened);
        return;
      }
      // R2 already holds the whole file: only verify is left.
      if (opened.session.status === "ASSEMBLED") {
        openedRef.current = opened;
        fileRef.current = file;
        setHasFile(true);
        await finish(opened, signal).catch(fail);
        return;
      }
      await drive(opened, file, fingerprint);
    },
    [drive, fail, finish, fingerprintOf, refuseOtherFile],
  );

  /**
   * Resumes from R2's part list; after a reload the uploader picks the same file again.
   * Without the file, a session past OPEN goes on to verify, and an OPEN one waits for the file.
   */
  const resume = useCallback(
    async (picked?: File) => {
      const known = openedRef.current;
      const file = picked ?? fileRef.current;
      // A cancel waiting for the server owns the row until it answers.
      if (!known || cancelling.current > 0) return;
      // Cancel aborts the check and gives the session back itself.
      const controller = new AbortController();
      controllerRef.current = controller;
      const { signal } = controller;
      patch({ state: "checking", message: null, readingFile: file !== null });
      try {
        if (!file) {
          const session = await readUpload(known.path);
          if (signal.aborted) return;
          const opened = { path: known.path, session };
          openedRef.current = opened;
          if (session.status === "OPEN") patch({ state: "resumable" });
          else await finish(opened, signal);
          return;
        }
        const fingerprint = await fingerprintOf(
          file,
          known.session.partSizeBytes,
          signal,
        );
        if (signal.aborted) return;
        if (!sameUploadFile(fingerprint, known.session)) {
          refuseOtherFile(known);
          return;
        }
        const session = await readUpload(known.path);
        if (signal.aborted) return;
        const opened = { path: known.path, session };
        // Only an OPEN session takes parts; any other goes to verify, which answers its outcome.
        if (session.status !== "OPEN") {
          openedRef.current = opened;
          await finish(opened, signal);
          return;
        }
        await drive(opened, file, fingerprint);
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

  /**
   * The row goes once the server confirms; a failed cancel keeps the session paused, to cancel again.
   * Answers whether the row went.
   */
  const cancel = useCallback(async (): Promise<boolean> => {
    controllerRef.current?.abort();
    const opened = openedRef.current;
    if (opened) {
      cancelling.current += 1;
      try {
        await cancelUpload(opened.path);
      } catch (error) {
        const closed =
          error instanceof UploadRequestError && CLOSED.has(error.code);
        if (!closed) {
          if (openedRef.current?.path === opened.path) {
            patch({ state: "resumable", ...failureOf(error) });
          }
          return false;
        }
      } finally {
        cancelling.current -= 1;
      }
    }
    // A newer upload took the row while this cancel waited.
    if (openedRef.current?.path !== opened?.path) return false;
    openedRef.current = null;
    fileRef.current = null;
    setHasFile(false);
    setRow(null);
    return true;
  }, [patch]);

  const remove = useCallback(() => {
    openedRef.current = null;
    fileRef.current = null;
    setHasFile(false);
    setRow(null);
  }, []);

  /** A failed row resumes its session; one that never opened starts over. */
  const retry = useCallback(async () => {
    if (openedRef.current) {
      await resume();
    } else if (restoreFailed.current) {
      restoreFailed.current = false;
      patch({ state: "checking", message: null, readingFile: false });
      setRestoreAttempt((n) => n + 1);
    } else {
      remove();
    }
  }, [patch, remove, resume]);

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
