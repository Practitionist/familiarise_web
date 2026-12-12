/**
 * The `MultipartUpload` session of a browser upload to R2 (a session's
 * recording, or a product file): a short-lived row beside an R2 multipart
 * upload, never the system of record. Its purpose names the bucket. Status
 * moves only by compare-and-set; R2 is never called inside a transaction.
 */

import {
  MultipartUploadPurpose,
  MultipartUploadStatus,
  type Prisma,
} from "@prisma/client";

import { oneToOneAppointmentOf } from "@/lib/compliance/erasure/one-to-one-bookings";
import { LATE_WRITE_WINDOW_MS } from "@/lib/compliance/erasure/storage-hold";
import { isUniqueViolation } from "@/lib/db/pg-errors";
import { digitalProductsBucket } from "@/lib/digital-products/storage";
import { reportSentryError } from "@/lib/observability/report";
import prisma, { type PrismaLike, type Tx } from "@/lib/prisma";
import {
  abortR2MultipartUpload,
  completeR2MultipartUpload,
  createR2PresignedUploadPartUrl,
  deleteR2Object,
  headR2Object,
  listR2MultipartParts,
  R2NoSuchUploadError,
} from "@/lib/storage/r2-client";
import {
  UPLOAD_PART_SIZE_BYTES,
  type UploadRejectReason,
  type UploadSessionView,
} from "@/lib/storage/multipart-contract";

const DAY_MS = 24 * 60 * 60 * 1000;
const SESSION_TTL_MS = DAY_MS;
/** An ASSEMBLED session lives this long from assembly: several runs of expire-recordings, which is due only in a nightly window. */
const ASSEMBLED_TTL_MS = 3 * DAY_MS;
/** Each R2 call of a storage release or an expired session's read-back is cut at this, or sooner at the caller's deadline. */
const RELEASE_CALL_TIMEOUT_MS = 15_000;
const PART_URL_TTL_SECONDS = 60 * 60;
const LIVE: MultipartUploadStatus[] = [
  MultipartUploadStatus.OPEN,
  MultipartUploadStatus.ASSEMBLED,
];

const uploadSessionSelect = {
  id: true,
  purpose: true,
  status: true,
  storageKey: true,
  r2UploadId: true,
  sizeBytes: true,
  partSizeBytes: true,
  originalName: true,
  occurrenceId: true,
  recordingId: true,
  productAssetId: true,
  uploadedById: true,
  rejectReason: true,
  contentFingerprint: true,
  expiresAt: true,
  createdAt: true,
} satisfies Prisma.MultipartUploadSelect;

/** The extended client reads `sizeBytes` as a number. */
export type UploadSession = NonNullable<
  Awaited<ReturnType<typeof findOwnUpload>>
>;

/** The bucket a session's object lives in: product files have their own, recordings use the default. */
function bucketOf(session: {
  purpose: MultipartUploadPurpose;
}): string | undefined {
  return session.purpose === MultipartUploadPurpose.PRODUCT_ASSET
    ? digitalProductsBucket()
    : undefined;
}

/** Assembled at or before this instant, an ASSEMBLED session is past its window. */
export const assembledCutoff = (now: Date) =>
  new Date(now.getTime() - ASSEMBLED_TTL_MS);

/** A live upload past its window: OPEN past its session TTL, or ASSEMBLED past its own window. */
function pastWindowWhere(now: Date) {
  return {
    OR: [
      { status: MultipartUploadStatus.OPEN, expiresAt: { lte: now } },
      {
        status: MultipartUploadStatus.ASSEMBLED,
        updatedAt: { lte: assembledCutoff(now) },
      },
    ],
  } satisfies Prisma.MultipartUploadWhereInput;
}

/** A live recording upload that may be reaped. Product sessions are the digital-products sweep's. */
export function expiredLiveUploadWhere(now: Date) {
  return {
    purpose: MultipartUploadPurpose.SESSION_RECORDING,
    ...pastWindowWhere(now),
  } satisfies Prisma.MultipartUploadWhereInput;
}

/** An ASSEMBLED session still inside its window from assembly: its file may yet be verified. */
export function assembledInWindowWhere(now: Date) {
  return {
    status: MultipartUploadStatus.ASSEMBLED,
    updatedAt: { gt: assembledCutoff(now) },
  } satisfies Prisma.MultipartUploadWhereInput;
}

/** `expiredLiveUploadWhere` for a row already read; the CAS re-checks it in SQL. */
export function isExpiredLiveUpload(
  session: Pick<UploadSession, "status" | "expiresAt"> & { updatedAt: Date },
  now: Date,
): boolean {
  if (session.status === MultipartUploadStatus.OPEN) {
    return session.expiresAt <= now;
  }
  return (
    session.status === MultipartUploadStatus.ASSEMBLED &&
    session.updatedAt <= assembledCutoff(now)
  );
}

/** Recording upload sessions matching `where`, least recently changed first; never a product session. */
export function findRecordingUploads(
  where: Prisma.MultipartUploadWhereInput,
  take: number,
) {
  return prisma.multipartUpload.findMany({
    where: { ...where, purpose: MultipartUploadPurpose.SESSION_RECORDING },
    orderBy: [{ updatedAt: "asc" }, { id: "asc" }],
    take,
    select: uploadSessionSelect,
  });
}

/** The object key an uploaded recording keeps for life; `deleteRecordingAssets` lists `recordings/<id>/`. */
export const recordingUploadKey = (recordingId: string, sessionId: string) =>
  `recordings/${recordingId}/upload-${sessionId}.mp4`;

export const partCountOf = (s: { sizeBytes: number; partSizeBytes: number }) =>
  Math.ceil(s.sizeBytes / s.partSizeBytes);

/** Every part is `partSizeBytes` except the last, which holds the rest. */
export function partLengthOf(
  s: { sizeBytes: number; partSizeBytes: number },
  partNumber: number,
): number {
  const count = partCountOf(s);
  return partNumber < count
    ? s.partSizeBytes
    : s.sizeBytes - s.partSizeBytes * (count - 1);
}

/** Inserts the OPEN session; null when the occurrence already has a live one (the partial unique index). */
export async function insertRecordingUpload(input: {
  id: string;
  occurrenceId: string;
  recordingId: string;
  uploadedById: string;
  originalName: string;
  sizeBytes: number;
  contentFingerprint: string;
  storageKey: string;
  r2UploadId: string;
  now: Date;
}) {
  try {
    return await prisma.multipartUpload.create({
      data: {
        id: input.id,
        purpose: MultipartUploadPurpose.SESSION_RECORDING,
        status: MultipartUploadStatus.OPEN,
        storageKey: input.storageKey,
        r2UploadId: input.r2UploadId,
        sizeBytes: input.sizeBytes,
        partSizeBytes: UPLOAD_PART_SIZE_BYTES,
        originalName: input.originalName,
        contentFingerprint: input.contentFingerprint,
        uploadedById: input.uploadedById,
        occurrenceId: input.occurrenceId,
        recordingId: input.recordingId,
        expiresAt: new Date(input.now.getTime() + SESSION_TTL_MS),
      },
      select: uploadSessionSelect,
    });
  } catch (error) {
    if (isUniqueViolation(error)) return null;
    throw error;
  }
}

/** The caller's own recording upload; the uploader predicate rides in the same read. */
export function findOwnUpload(
  db: Pick<PrismaLike, "multipartUpload">,
  id: string,
  userId: string,
) {
  return db.multipartUpload.findFirst({
    where: {
      id,
      uploadedById: userId,
      purpose: MultipartUploadPurpose.SESSION_RECORDING,
    },
    select: uploadSessionSelect,
  });
}

/**
 * Inserts a product file's OPEN session on `tx`, in the transaction that
 * reserves its PENDING asset; the object takes the asset's own key.
 */
export function insertProductAssetUploadTx(
  tx: Tx,
  input: {
    productAssetId: string;
    uploadedById: string;
    originalName: string;
    sizeBytes: number;
    contentFingerprint: string;
    storageKey: string;
    r2UploadId: string;
    now: Date;
  },
) {
  return tx.multipartUpload.create({
    data: {
      purpose: MultipartUploadPurpose.PRODUCT_ASSET,
      status: MultipartUploadStatus.OPEN,
      storageKey: input.storageKey,
      r2UploadId: input.r2UploadId,
      sizeBytes: input.sizeBytes,
      partSizeBytes: UPLOAD_PART_SIZE_BYTES,
      originalName: input.originalName,
      contentFingerprint: input.contentFingerprint,
      uploadedById: input.uploadedById,
      productAssetId: input.productAssetId,
      expiresAt: new Date(input.now.getTime() + SESSION_TTL_MS),
    },
    select: uploadSessionSelect,
  });
}

/** A product file's session; the product and its owner ride in the same read, so another product's id reads as none. */
export function findProductAssetUpload(
  db: Pick<PrismaLike, "multipartUpload">,
  where: {
    assetId: string;
    productId: string;
    /** The product's owner pair, exactly as stored: one consultant or one organisation. */
    owner: {
      expertProfileId: string | null;
      organizationId: string | null;
    };
  },
) {
  return db.multipartUpload.findFirst({
    where: {
      purpose: MultipartUploadPurpose.PRODUCT_ASSET,
      productAsset: {
        id: where.assetId,
        productId: where.productId,
        product: {
          expertProfileId: where.owner.expertProfileId,
          organizationId: where.owner.organizationId,
        },
      },
    },
    select: uploadSessionSelect,
  });
}

/** Presigned part URLs, each signing its part's exact byte count. */
export function presignUploadParts(
  session: UploadSession,
  partNumbers: number[],
  now: Date,
): Array<{ partNumber: number; url: string }> {
  return partNumbers.map((partNumber) => ({
    partNumber,
    url: createR2PresignedUploadPartUrl({
      key: session.storageKey,
      uploadId: session.r2UploadId,
      partNumber,
      contentLength: partLengthOf(session, partNumber),
      expiresInSeconds: PART_URL_TTL_SECONDS,
      now,
      bucket: bucketOf(session),
    }),
  }));
}

/** The fields an R2 read-back of a session needs. */
type UploadStorageRef = Pick<
  UploadSession,
  "id" | "purpose" | "storageKey" | "r2UploadId" | "sizeBytes" | "partSizeBytes"
>;

/** Part numbers R2 holds at the declared size; throws `R2NoSuchUploadError` once R2 no longer holds the upload. */
async function heldParts(session: UploadStorageRef, signal?: AbortSignal) {
  const count = partCountOf(session);
  const parts = await listR2MultipartParts({
    key: session.storageKey,
    uploadId: session.r2UploadId,
    bucket: bucketOf(session),
    signal,
  });
  return parts.filter(
    (p) =>
      p.partNumber <= count && p.size === partLengthOf(session, p.partNumber),
  );
}

/**
 * The session as the browser sees it; an OPEN session lists the parts R2 holds,
 * for resume. One R2 no longer holds is settled first and answered as it now stands.
 */
export async function describeUpload(
  session: UploadSession,
): Promise<UploadSessionView | null> {
  if (session.status !== MultipartUploadStatus.OPEN) {
    return uploadView(session, []);
  }
  try {
    const held = await heldParts(session);
    return uploadView(
      session,
      held.map((p) => p.partNumber),
    );
  } catch (error) {
    if (!(error instanceof R2NoSuchUploadError)) throw error;
  }
  await settleVanishedUpload(session);
  const settled = await prisma.multipartUpload.findUnique({
    where: { id: session.id },
    select: uploadSessionSelect,
  });
  return settled ? uploadView(settled, []) : null;
}

export function uploadView(
  session: UploadSession,
  uploadedPartNumbers: number[],
): UploadSessionView {
  return {
    id: session.id,
    status: session.status,
    originalName: session.originalName,
    sizeBytes: session.sizeBytes,
    partSizeBytes: session.partSizeBytes,
    partCount: partCountOf(session),
    expiresAt: session.expiresAt.toISOString(),
    uploadedPartNumbers,
    rejectReason: rejectReasonOf(session.rejectReason),
    contentFingerprint: session.contentFingerprint,
    recordingId:
      session.status === MultipartUploadStatus.DONE
        ? session.recordingId
        : null,
  };
}

export function rejectReasonOf(
  value: string | null,
): UploadRejectReason | null {
  switch (value) {
    case "NOT_MP4":
    case "NO_VIDEO_TRACK":
    case "UNSUPPORTED_VIDEO_CODEC":
    case "UNSUPPORTED_AUDIO_CODEC":
    case "ENCRYPTED":
    case "MOOV_TOO_LARGE":
    case "TRUNCATED":
    case "SIZE_MISMATCH":
      return value;
    default:
      return null;
  }
}

type CompleteOutcome =
  | { kind: "assembled" }
  | { kind: "incomplete"; missingPartNumbers: number[] }
  | { kind: "expired" }
  | { kind: "closed" };

/** CAS OPEN → ASSEMBLED; a lost race is fine when the winner also assembled. */
async function markAssembled(
  session: Pick<UploadSession, "id">,
): Promise<CompleteOutcome> {
  const { count } = await prisma.multipartUpload.updateMany({
    where: { id: session.id, status: MultipartUploadStatus.OPEN },
    data: { status: MultipartUploadStatus.ASSEMBLED },
  });
  if (count === 1) return { kind: "assembled" };
  const now = await prisma.multipartUpload.findUnique({
    where: { id: session.id },
    select: { status: true },
  });
  return now?.status === MultipartUploadStatus.ASSEMBLED
    ? { kind: "assembled" }
    : { kind: "closed" };
}

/** R2 no longer holds the upload: it was completed when the object is there at the declared size. */
async function vanishedUploadCompleted(
  session: Pick<UploadSession, "purpose" | "storageKey" | "sizeBytes">,
  signal?: AbortSignal,
): Promise<boolean> {
  const head = await headR2Object({
    key: session.storageKey,
    bucket: bucketOf(session),
    signal,
  });
  return head?.contentLength === session.sizeBytes;
}

/** R2 no longer holds the upload: a replayed complete when the object is there at the declared size. */
async function settleVanishedUpload(
  session: UploadSession,
): Promise<CompleteOutcome> {
  if (await vanishedUploadCompleted(session)) return markAssembled(session);
  await prisma.multipartUpload.updateMany({
    where: { id: session.id, status: MultipartUploadStatus.OPEN },
    data: { status: MultipartUploadStatus.ABORTED },
  });
  return { kind: "expired" };
}

/**
 * Checks R2's own part list against the declared size (every part present at
 * its exact length), assembles the object and moves the session to ASSEMBLED.
 */
export async function completeUpload(
  session: UploadSession,
  now: Date,
): Promise<CompleteOutcome> {
  if (session.status === MultipartUploadStatus.ASSEMBLED) {
    return { kind: "assembled" };
  }
  if (session.status !== MultipartUploadStatus.OPEN) return { kind: "closed" };
  if (session.expiresAt <= now) {
    // A complete R2 committed before expiry whose answer was lost: the object is kept, not expired.
    try {
      await heldParts(session);
    } catch (error) {
      if (error instanceof R2NoSuchUploadError) {
        return settleVanishedUpload(session);
      }
      throw error;
    }
    return { kind: "expired" };
  }

  let parts: Awaited<ReturnType<typeof heldParts>>;
  try {
    parts = await heldParts(session);
  } catch (error) {
    if (error instanceof R2NoSuchUploadError) {
      return settleVanishedUpload(session);
    }
    throw error;
  }
  const held = new Set(parts.map((p) => p.partNumber));
  const missingPartNumbers = Array.from(
    { length: partCountOf(session) },
    (_, i) => i + 1,
  ).filter((n) => !held.has(n));
  if (missingPartNumbers.length > 0) {
    return { kind: "incomplete", missingPartNumbers };
  }

  try {
    await completeR2MultipartUpload({
      key: session.storageKey,
      uploadId: session.r2UploadId,
      parts: parts.map((p) => ({ partNumber: p.partNumber, etag: p.etag })),
      bucket: bucketOf(session),
    });
  } catch (error) {
    if (error instanceof R2NoSuchUploadError) {
      return settleVanishedUpload(session);
    }
    throw error;
  }
  return markAssembled(session);
}

/** Stages what closing a session tells its uploader, on the transaction that closes it. */
export type StageOnClose = (tx: Tx) => Promise<void>;

/** One session's CAS; with `stage`, the CAS and the staging commit together. True when it matched. */
async function casThenStage(
  cas: (db: Pick<Tx, "multipartUpload">) => Promise<{ count: number }>,
  stage: StageOnClose | undefined,
): Promise<boolean> {
  if (!stage) return (await cas(prisma)).count === 1;
  return prisma.$transaction(async (tx) => {
    if ((await cas(tx)).count !== 1) return false;
    await stage(tx);
    return true;
  });
}

/** CAS ASSEMBLED → REJECTED, then deletes the object; false when the session had moved on. */
export async function rejectUpload(
  session: UploadSession,
  reason: UploadRejectReason,
  stage?: StageOnClose,
): Promise<boolean> {
  const closed = await casThenStage(
    (db) =>
      db.multipartUpload.updateMany({
        where: { id: session.id, status: MultipartUploadStatus.ASSEMBLED },
        data: { status: MultipartUploadStatus.REJECTED, rejectReason: reason },
      }),
    stage,
  );
  if (!closed) return false;
  await releaseUploadStorage([session], { bucket: bucketOf(session) });
  return true;
}

/** CAS ASSEMBLED → `to` on `tx`; the caller requires a count of 1. */
export async function settleAssembledUploadTx(
  tx: Tx,
  id: string,
  to: "DONE" | "ABORTED",
): Promise<number> {
  const { count } = await tx.multipartUpload.updateMany({
    where: { id, status: MultipartUploadStatus.ASSEMBLED },
    data: { status: to },
  });
  return count;
}

/**
 * Cancel: CAS OPEN|ASSEMBLED → ABORTED (a product session matched by its asset,
 * a recording by its uploader), then discard the upload and the object. A
 * repeat on an ABORTED session retries that release; "aborted" only once R2 confirms both.
 */
export async function cancelUpload(
  session: UploadSession,
): Promise<"aborted" | "unreleased" | "closed"> {
  const { count } = await prisma.multipartUpload.updateMany({
    where: {
      id: session.id,
      ...(session.purpose === MultipartUploadPurpose.PRODUCT_ASSET
        ? { productAssetId: session.productAssetId }
        : { uploadedById: session.uploadedById }),
      status: { in: LIVE },
    },
    data: { status: MultipartUploadStatus.ABORTED },
  });
  if (count !== 1) {
    const now = await prisma.multipartUpload.findUnique({
      where: { id: session.id },
      select: { status: true },
    });
    if (now?.status !== MultipartUploadStatus.ABORTED) return "closed";
  }
  const failures = await releaseUploadStorage([session], {
    bucket: bucketOf(session),
  });
  return failures.length === 0 ? "aborted" : "unreleased";
}

/**
 * CAS a session matching `guard` (and its own purpose) to ABORTED, then
 * release its R2 storage in that purpose's bucket; a failed release leaves the row ABORTED.
 */
export async function abortUploadWhere(
  session: Pick<UploadSession, "id" | "purpose" | "storageKey" | "r2UploadId">,
  guard: Prisma.MultipartUploadWhereInput,
  deadline?: number,
  stage?: StageOnClose,
): Promise<{ aborted: boolean; failures: string[] }> {
  const closed = await casThenStage(
    (db) =>
      db.multipartUpload.updateMany({
        where: { purpose: session.purpose, ...guard, id: session.id },
        data: { status: MultipartUploadStatus.ABORTED },
      }),
    stage,
  );
  if (!closed) return { aborted: false, failures: [] };
  return {
    aborted: true,
    failures: await releaseUploadStorage([session], {
      bucket: bucketOf(session),
      deadline,
    }),
  };
}

/** Reaps one expired live recording session; the open route and the sweep share it. A product session never matches. */
export function reapExpiredUpload(
  session: Pick<UploadSession, "id" | "purpose" | "storageKey" | "r2UploadId">,
  now: Date,
  deadline?: number,
  stage?: StageOnClose,
) {
  return abortUploadWhere(
    session,
    expiredLiveUploadWhere(now),
    deadline,
    stage,
  );
}

/** Runs `call` under a signal that fires at the per-call cap or at `deadline` (epoch ms), whichever comes first. */
async function withReleaseSignal<T>(
  deadline: number | undefined,
  call: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const cap =
    deadline === undefined
      ? RELEASE_CALL_TIMEOUT_MS
      : Math.max(0, Math.min(RELEASE_CALL_TIMEOUT_MS, deadline - Date.now()));
  const controller = new AbortController();
  const timer = setTimeout(
    () => controller.abort(new Error("R2 storage call timed out")),
    cap,
  );
  try {
    return await call(controller.signal);
  } finally {
    clearTimeout(timer);
  }
}

/** What R2 says of an expired OPEN session once its upload is closed there; only "gone" may be reaped. */
export type ExpiredOpenCheck =
  | { kind: "completed" }
  | { kind: "gone" }
  | { kind: "inconclusive"; failure: string };

/** Whether R2 still holds the upload, bounded like a release; any answer but parts or NoSuchUpload throws. */
async function uploadStillHeld(
  session: UploadStorageRef,
  deadline?: number,
): Promise<boolean> {
  try {
    await withReleaseSignal(deadline, (signal) => heldParts(session, signal));
    return true;
  } catch (error) {
    if (error instanceof R2NoSuchUploadError) return false;
    throw error;
  }
}

/**
 * Settles an expired OPEN session at R2 before a reap: an upload R2 still holds is aborted and read again, so a
 * completion in flight is decided first; an object of the declared size then promotes it, any doubt is inconclusive.
 */
export async function reconcileExpiredOpenUpload(
  session: UploadStorageRef,
  deadline?: number,
): Promise<ExpiredOpenCheck> {
  const inconclusive = (error: unknown): ExpiredOpenCheck => ({
    kind: "inconclusive",
    failure: `upload ${session.id}: ${error instanceof Error ? error.message : String(error)}`,
  });
  let completed: boolean;
  try {
    if (await uploadStillHeld(session, deadline)) {
      const aborted = await withReleaseSignal(deadline, (signal) =>
        abortR2MultipartUpload({
          key: session.storageKey,
          uploadId: session.r2UploadId,
          bucket: bucketOf(session),
          signal,
        }),
      );
      if (!aborted.success) {
        return inconclusive(aborted.error ?? "R2 AbortMultipartUpload failed");
      }
      if (await uploadStillHeld(session, deadline)) {
        return inconclusive("R2 still lists the upload after its abort");
      }
    }
    completed = await withReleaseSignal(deadline, (signal) =>
      vanishedUploadCompleted(session, signal),
    );
  } catch (error) {
    return inconclusive(error);
  }
  if (!completed) return { kind: "gone" };
  // A lost race leaves the row closed; the reap's own CAS then finds nothing to take.
  const outcome = await markAssembled(session);
  return outcome.kind === "assembled"
    ? { kind: "completed" }
    : { kind: "gone" };
}

/**
 * Aborts each R2 upload and deletes its object in `bucket`, each call bounded by the
 * per-call cap and `deadline`; one failure line per upload that did not confirm both.
 */
export async function releaseUploadStorage(
  sessions: Array<Pick<UploadSession, "id" | "storageKey" | "r2UploadId">>,
  { bucket, deadline }: { bucket?: string; deadline?: number } = {},
): Promise<string[]> {
  const failures: string[] = [];
  for (const session of sessions) {
    const aborted = await withReleaseSignal(deadline, (signal) =>
      abortR2MultipartUpload({
        key: session.storageKey,
        uploadId: session.r2UploadId,
        bucket,
        signal,
      }),
    );
    const deleted = await withReleaseSignal(deadline, (signal) =>
      deleteR2Object({ key: session.storageKey, bucket, signal }),
    ).catch((error: unknown) => ({
      success: false,
      error: error instanceof Error ? error.message : String(error),
    }));
    if (!aborted.success || !deleted.success) {
      failures.push(
        `upload ${session.id}: ${aborted.error ?? deleted.error ?? "R2 cleanup failed"}`,
      );
    }
  }
  return failures;
}

/** CAS the live sessions of these product files to ABORTED; their assets are being discarded. */
export function abortProductAssetUploads(
  db: Pick<PrismaLike, "multipartUpload">,
  productAssetIds: string[],
) {
  return db.multipartUpload.updateMany({
    where: {
      purpose: MultipartUploadPurpose.PRODUCT_ASSET,
      productAssetId: { in: productAssetIds },
      status: { in: LIVE },
    },
    data: { status: MultipartUploadStatus.ABORTED },
  });
}

/**
 * Sweep: CAS to ABORTED the sessions of these product files that are still past their
 * window when the write runs; answers the files whose session this call took.
 */
export async function claimExpiredProductAssetUploads(
  productAssetIds: string[],
  now: Date,
): Promise<Set<string>> {
  if (productAssetIds.length === 0) return new Set();
  const taken = await prisma.multipartUpload.updateManyAndReturn({
    where: {
      purpose: MultipartUploadPurpose.PRODUCT_ASSET,
      productAssetId: { in: productAssetIds },
      ...pastWindowWhere(now),
    },
    data: { status: MultipartUploadStatus.ABORTED },
    select: { productAssetId: true },
  });
  return new Set(
    taken.flatMap((r) => (r.productAssetId ? [r.productAssetId] : [])),
  );
}

/** Settles a product file's session on `tx` with its asset's verdict; a single-PUT file has none. */
export function settleProductAssetUploadTx(
  tx: Tx,
  productAssetId: string,
  to: "DONE" | "REJECTED",
) {
  return tx.multipartUpload.updateMany({
    where: { productAssetId, status: { in: LIVE } },
    data: { status: to },
  });
}

/** An erased user's uploads: their own, and anyone's recording of a 1:1 session they were in. */
function erasedUserUploads(userId: string): Prisma.MultipartUploadWhereInput {
  return {
    OR: [
      { uploadedById: userId },
      { occurrence: { appointment: oneToOneAppointmentOf({ id: userId }) } },
    ],
  };
}

/** Erasure: CAS the erased user's live uploads to ABORTED inside the scrub transaction. */
export function abortUserUploadsTx(
  tx: Pick<Tx, "multipartUpload">,
  userId: string,
) {
  return tx.multipartUpload.updateManyAndReturn({
    where: { ...erasedUserUploads(userId), status: { in: LIVE } },
    data: { status: MultipartUploadStatus.ABORTED },
    select: {
      id: true,
      purpose: true,
      storageKey: true,
      r2UploadId: true,
      uploadedById: true,
      occurrenceId: true,
      originalName: true,
    },
  });
}

type ErasedUpload = Pick<
  UploadSession,
  "id" | "purpose" | "storageKey" | "r2UploadId"
>;

/** Releases each session's R2 storage in its purpose's bucket; the ids whose release R2 confirmed, and a line per failure. */
async function releaseByPurpose(
  sessions: ErasedUpload[],
): Promise<{ released: string[]; failures: string[] }> {
  const released: string[] = [];
  const failures: string[] = [];
  for (const session of sessions) {
    let failed: string[];
    try {
      failed = await releaseUploadStorage([session], {
        bucket: bucketOf(session),
      });
    } catch (error) {
      // An unconfigured product bucket is a failure to report, never a throw after commit.
      failed = [
        `upload ${session.id}: ${error instanceof Error ? error.message : String(error)}`,
      ];
    }
    if (failed.length === 0) released.push(session.id);
    failures.push(...failed);
  }
  return { released, failures };
}

function erasedUploadFailures(failures: string[], userId: string): string[] {
  if (failures.length === 0) return [];
  reportSentryError(new Error("Upload storage not released on erasure"), {
    subsystem: "compliance",
    op: "scrubUser.releaseUploads",
    extra: { userId, failed: failures.length, sample: failures.slice(0, 5) },
  });
  return [
    `multipart_uploads: ${failures.length} upload(s) not confirmed deleted from R2`,
  ];
}

/** After the scrub commits: release each aborted upload's R2 storage, reporting once for the run. */
export async function releaseErasedUserUploads(
  sessions: ErasedUpload[],
  userId: string,
): Promise<string[]> {
  if (sessions.length === 0) return [];
  const { failures } = await releaseByPurpose(sessions);
  return erasedUploadFailures(failures, userId);
}

/**
 * The erasure retry: aborts any session opened meanwhile, releases the R2 storage of every
 * ABORTED or REJECTED one, then deletes the ABORTED rows R2 confirmed. A row younger than the late-write window
 * stays: only it names the object a completion still in flight could publish.
 */
export async function retryErasedUserUploads(
  db: Pick<PrismaLike, "multipartUpload">,
  userId: string,
): Promise<string[]> {
  await abortUserUploadsTx(db, userId);
  const sessions = await db.multipartUpload.findMany({
    where: {
      ...erasedUserUploads(userId),
      status: {
        in: [MultipartUploadStatus.ABORTED, MultipartUploadStatus.REJECTED],
      },
    },
    select: { id: true, purpose: true, storageKey: true, r2UploadId: true },
  });
  if (sessions.length === 0) return [];
  const { released, failures } = await releaseByPurpose(sessions);
  if (released.length > 0) {
    await db.multipartUpload.deleteMany({
      where: {
        id: { in: released },
        status: MultipartUploadStatus.ABORTED,
        updatedAt: { lt: new Date(Date.now() - LATE_WRITE_WINDOW_MS) },
      },
    });
  }
  return erasedUploadFailures(failures, userId);
}
