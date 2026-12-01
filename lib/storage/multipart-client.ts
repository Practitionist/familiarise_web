/**
 * Browser side of a multipart upload: PUTs the file's parts straight to R2
 * three at a time with per-part retry, and resumes from the part list the
 * server reads from R2. Each consumer opens its own session; the session's
 * routes live under one path (GET status, DELETE cancel, `/parts`,
 * `/complete`). The browser never handles ETags.
 */

import type { z } from "zod";

import {
  resolveFileErrorCode,
  type FileErrorCode,
} from "@/lib/documents/file-errors";
import { fileFingerprint } from "@/lib/storage/file-fingerprint";
import { probeMp4, type Mp4Probe } from "@/lib/storage/mp4-probe";
import {
  cancelResultSchema,
  completeResultSchema,
  MAX_PARTS_PER_PRESIGN,
  presignedPartsSchema,
  UPLOAD_MAX_BYTES,
  uploadRejectCopy,
  uploadSessionSchema,
  type UploadSessionView,
} from "@/lib/storage/multipart-contract";
import {
  verifyResultSchema,
  type OpenUploadBody,
  type VerifyResult,
} from "@/lib/stream/recording-upload-contract";

const RECORDING_BASE = "/api/stream/recordings/uploads";
const PART_CONCURRENCY = 3;
const PART_ATTEMPTS = 5;
const BACKOFF_BASE_MS = 1_000;
/** Presigned part URLs live an hour; one older than this is signed again before use. */
const PART_URL_REUSE_MS = 50 * 60 * 1000;
/** A part PUT gives up after this plus its bytes at 64 KB/s, so a stalled one is retried. */
const PART_PUT_FLOOR_MS = 60_000;
const PART_PUT_FLOOR_BYTES_PER_SECOND = 64 * 1024;

/** One PUT attempt's deadline: slow connections finish inside it, a stall does not. */
const partPutDeadlineMs = (bytes: number) =>
  PART_PUT_FLOOR_MS +
  Math.ceil((bytes / PART_PUT_FLOOR_BYTES_PER_SECOND) * 1000);

/** A part-signing request gives up after this, so a stalled one is retried. */
const PRESIGN_DEADLINE_MS = 30_000;

/** `call` under a signal that also fires at `ms`; only the outer signal means pause or cancel. */
async function withAttemptDeadline<T>(
  outer: AbortSignal,
  ms: number,
  call: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  // A pause that landed before this attempt stops it before it starts.
  outer.throwIfAborted();
  const attempt = new AbortController();
  const onAbort = () => attempt.abort(outer.reason);
  outer.addEventListener("abort", onAbort, { once: true });
  const timer = setTimeout(
    () => attempt.abort(new Error("The part upload stalled")),
    ms,
  );
  try {
    return await call(attempt.signal);
  } finally {
    clearTimeout(timer);
    outer.removeEventListener("abort", onAbort);
  }
}

/** A refused API call: the route's code and any fields it sent beside it. */
export class UploadRequestError extends Error {
  readonly code: FileErrorCode;
  readonly status: number;
  readonly fields: Record<string, unknown>;

  constructor(code: FileErrorCode, status: number, fields = {}) {
    super(code);
    this.name = "UploadRequestError";
    this.code = code;
    this.status = status;
    this.fields = fields;
  }
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/** A refusal of the file before any byte is sent, with its reason and fix. */
export class UploadRejectedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UploadRejectedError";
  }
}

/** An opened session and the path its routes live under. */
export interface OpenedUpload {
  path: string;
  session: UploadSessionView;
}

/** Calls an upload route and parses its answer; a refusal throws `UploadRequestError`. */
async function callUploadRoute<T extends z.ZodTypeAny>(
  url: string,
  init: RequestInit,
  schema: T,
): Promise<z.infer<T>> {
  let res: Response;
  try {
    res = await fetch(url, {
      ...init,
      headers: init.body ? { "Content-Type": "application/json" } : undefined,
    });
  } catch (error) {
    if (init.signal?.aborted) throw error;
    throw new UploadRequestError("NETWORK", 0);
  }
  const body: unknown = await res.json().catch(() => null);
  if (!res.ok) {
    const fields = isRecord(body) ? body : {};
    const code = typeof fields.code === "string" ? fields.code : null;
    throw new UploadRequestError(
      resolveFileErrorCode(res.status, code),
      res.status,
      fields,
    );
  }
  const parsed = schema.safeParse(body);
  if (!parsed.success) throw new UploadRequestError("SERVER_ERROR", res.status);
  return parsed.data;
}

const json = (body: unknown) => JSON.stringify(body);

/** Where a recording upload's session routes live. */
export const recordingUploadPath = (id: string) =>
  `${RECORDING_BASE}/${encodeURIComponent(id)}`;

export function openUpload(body: OpenUploadBody): Promise<UploadSessionView> {
  return callUploadRoute(
    RECORDING_BASE,
    { method: "POST", body: json(body) },
    uploadSessionSchema,
  );
}

export function readUpload(path: string): Promise<UploadSessionView> {
  return callUploadRoute(path, { method: "GET" }, uploadSessionSchema);
}

export async function completeUpload(path: string): Promise<void> {
  await callUploadRoute(
    `${path}/complete`,
    { method: "POST" },
    completeResultSchema,
  );
}

export function verifyUpload(path: string): Promise<VerifyResult> {
  return callUploadRoute(
    `${path}/verify`,
    { method: "POST" },
    verifyResultSchema,
  );
}

export async function cancelUpload(path: string): Promise<void> {
  await callUploadRoute(path, { method: "DELETE" }, cancelResultSchema);
}

function readBlob(blob: Blob): Promise<Uint8Array<ArrayBuffer>> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const { result } = reader;
      if (result instanceof ArrayBuffer) resolve(new Uint8Array(result));
      else reject(new Error("The file could not be read"));
    };
    reader.onerror = () => reject(reader.error ?? new Error("Read failed"));
    reader.readAsArrayBuffer(blob);
  });
}

/** The advisory pre-check: the same probe the server runs, over the local file. */
export function probeLocalFile(file: Blob): Promise<Mp4Probe> {
  return probeMp4({
    size: file.size,
    read: (start, endInclusive) =>
      readBlob(file.slice(start, endInclusive + 1)),
  });
}

/** Refuses a video before upload when it is over 2 GiB or the probe rejects it; an unreadable file is left to the server. */
export async function checkLocalVideo(file: Blob): Promise<void> {
  if (file.size > UPLOAD_MAX_BYTES) {
    throw new UploadRejectedError(
      "This file is over 2 GB. Export a shorter or smaller H.264 MP4.",
    );
  }
  const probe = await probeLocalFile(file).catch(() => null);
  if (probe && !probe.ok) {
    throw new UploadRejectedError(uploadRejectCopy(probe.reason, probe.codec));
  }
}

/** The local file's content fingerprint, its parts cut at `partSizeBytes`; an abort stops it before the next part. */
export function fingerprintLocalFile(
  file: Blob,
  partSizeBytes: number,
  signal?: AbortSignal,
): Promise<string> {
  return fileFingerprint({
    size: file.size,
    partSizeBytes,
    read: (start, endExclusive) => {
      signal?.throwIfAborted();
      return readBlob(file.slice(start, endExclusive));
    },
  });
}

/** A session takes parts only of the file whose fingerprint it holds; one holding none takes no file. */
export const sameUploadFile = (
  fingerprint: string,
  session: Pick<UploadSessionView, "contentFingerprint">,
) =>
  session.contentFingerprint !== null &&
  session.contentFingerprint === fingerprint;

const partLength = (s: UploadSessionView, partNumber: number) =>
  partNumber < s.partCount
    ? s.partSizeBytes
    : s.sizeBytes - s.partSizeBytes * (s.partCount - 1);

/** Bytes the given parts hold, for progress. */
export const bytesOf = (s: UploadSessionView, partNumbers: number[]) =>
  partNumbers.reduce((sum, n) => sum + partLength(s, n), 0);

/** Part numbers still to send. */
const missingParts = (
  s: UploadSessionView,
  held: number[] = s.uploadedPartNumbers,
) => {
  const have = new Set(held);
  return Array.from({ length: s.partCount }, (_, i) => i + 1).filter(
    (n) => !have.has(n),
  );
};

/** Waits `ms`, or rejects as soon as `signal` aborts. */
function wait(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(signal.reason);
      return;
    }
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

/** A part PUT R2 refused for good: retrying the same bytes cannot help. */
export class PermanentPartError extends Error {}

/** Timeouts and throttling pass with time; every other 4xx answers the same on retry. */
const TRANSIENT_STATUSES = new Set([408, 429]);

/** What a part PUT's status asks for: done, a fresh URL, another try, or giving up. */
function partPutAction(
  status: number,
): "ok" | "resign" | "retry" | "permanent" {
  if (status >= 200 && status < 300) return "ok";
  // An expired or mis-signed URL is signed again.
  if (status === 403) return "resign";
  if (status >= 400 && status < 500 && !TRANSIENT_STATUSES.has(status)) {
    return "permanent";
  }
  return "retry";
}

/** Whether a caught error ends the part: a refusal from R2 or the upload API that a retry cannot change. */
function isPermanentPartFailure(error: unknown): boolean {
  if (error instanceof PermanentPartError) return true;
  return (
    error instanceof UploadRequestError &&
    error.code !== "NETWORK" &&
    error.status < 500 &&
    !TRANSIENT_STATUSES.has(error.status)
  );
}

interface SendPartsOptions {
  signal: AbortSignal;
  /** The fingerprint of `file`; the server signs parts only when it matches the session's. */
  contentFingerprint: string;
  /** Bytes R2 holds so far, the resumed parts included. */
  onProgress: (uploadedBytes: number) => void;
  /** Exponential backoff base; tests shorten it. */
  backoffMs?: number;
}

/**
 * PUTs every part the session does not hold yet, three at a time. Each part
 * retries with exponential backoff; an abort stops every in-flight PUT and
 * leaves the session OPEN for a later resume.
 */
export async function sendMissingParts(
  path: string,
  session: UploadSessionView,
  file: Blob,
  opts: SendPartsOptions,
): Promise<void> {
  // One failed part stops the others; the caller's abort stops them all.
  const stop = new AbortController();
  const onAbort = () => stop.abort(opts.signal.reason);
  if (opts.signal.aborted) onAbort();
  opts.signal.addEventListener("abort", onAbort, { once: true });
  const { signal } = stop;
  const backoff = opts.backoffMs ?? BACKOFF_BASE_MS;
  const queue = missingParts(session);
  const urls = new Map<number, { url: string; at: number }>();
  let uploaded = bytesOf(session, session.uploadedPartNumbers);
  opts.onProgress(uploaded);

  const presign = async (partNumber: number) => {
    const batch = [partNumber, ...queue].slice(0, MAX_PARTS_PER_PRESIGN);
    const { parts } = await withAttemptDeadline(
      signal,
      PRESIGN_DEADLINE_MS,
      (attemptSignal) =>
        callUploadRoute(
          `${path}/parts`,
          {
            method: "POST",
            body: json({
              partNumbers: batch,
              contentFingerprint: opts.contentFingerprint,
            }),
            signal: attemptSignal,
          },
          presignedPartsSchema,
        ),
    );
    const at = Date.now();
    for (const p of parts) urls.set(p.partNumber, { url: p.url, at });
  };

  // Workers share one presign in flight instead of each asking for the same batch.
  let inFlight: Promise<void> | null = null;
  const urlFor = async (partNumber: number, fresh: boolean) => {
    if (!fresh && inFlight) await inFlight;
    const cached = urls.get(partNumber);
    if (!fresh && cached && Date.now() - cached.at < PART_URL_REUSE_MS) {
      return cached.url;
    }
    urls.delete(partNumber);
    const request = presign(partNumber);
    inFlight = request;
    try {
      await request;
    } finally {
      if (inFlight === request) inFlight = null;
    }
    const signed = urls.get(partNumber);
    if (!signed) throw new UploadRequestError("SERVER_ERROR", 0);
    return signed.url;
  };

  const sendPart = async (partNumber: number) => {
    const start = (partNumber - 1) * session.partSizeBytes;
    const body = file.slice(start, start + partLength(session, partNumber));
    let fresh = false;
    for (let attempt = 1; ; attempt++) {
      signal.throwIfAborted();
      try {
        const url = await urlFor(partNumber, fresh);
        const res: Response = await withAttemptDeadline(
          signal,
          partPutDeadlineMs(body.size),
          (attemptSignal) =>
            fetch(url, { method: "PUT", body, signal: attemptSignal }),
        );
        const action = partPutAction(res.status);
        if (action === "ok") return;
        fresh = action === "resign";
        if (action === "permanent") {
          throw new PermanentPartError(
            `Part ${partNumber} refused (${res.status})`,
          );
        }
      } catch (error) {
        if (signal.aborted || isPermanentPartFailure(error)) throw error;
      }
      if (attempt >= PART_ATTEMPTS) {
        throw new UploadRequestError("NETWORK", 0);
      }
      await wait(backoff * 2 ** (attempt - 1), signal);
    }
  };

  const worker = async () => {
    for (let next = queue.shift(); next !== undefined; next = queue.shift()) {
      await sendPart(next);
      uploaded += partLength(session, next);
      opts.onProgress(uploaded);
    }
  };
  try {
    await Promise.all(Array.from({ length: PART_CONCURRENCY }, worker));
  } catch (error) {
    stop.abort(error);
    throw opts.signal.aborted ? opts.signal.reason : error;
  } finally {
    opts.signal.removeEventListener("abort", onAbort);
  }
}
