import prisma from "@/lib/prisma";
import {
  deleteR2Object,
  getR2ObjectRange,
  headR2Object,
  R2PreconditionFailedError,
} from "@/lib/storage/r2-client";
import {
  DIGITAL_PRODUCT_MULTIPART_THRESHOLD_BYTES,
  isDigitalProductMime,
  isDigitalProductVideo,
  maxFileBytesFor,
  mimePolicy,
} from "@/lib/digital-products/constants";
import { probeMp4 } from "@/lib/storage/mp4-probe";
import { settleProductAssetUploadTx } from "@/lib/storage/multipart-upload";
import { lockDigitalProductRow } from "@/lib/digital-products/product-lock";
import { checkFileSignature } from "@/lib/digital-products/file-signature";
import { inspectZip } from "@/lib/digital-products/zip-inspect";
import { digitalProductsBucket } from "@/lib/digital-products/storage";
import { formatRejectReason } from "@/lib/digital-products/reject-reasons";
import { purgeSupersededObjects } from "@/lib/digital-products/storage-sweep";

const HEADER_BYTES = 4096;
/** The MP4 probe's whole budget; the edge times a request out near 26 s. */
const PROBE_TIMEOUT_MS = 15_000;

export type AssetVerification =
  | { status: "VERIFIED" }
  | { status: "REJECTED"; reason: string }
  /** The object is not in the bucket yet; the asset stays PENDING. */
  | { status: "MISSING" }
  /** The object changed while it was read; the asset stays PENDING. */
  | { status: "CHANGED" }
  /** Another request already settled this asset. */
  | { status: "SETTLED" }
  /** Its upload session was cancelled or aborted first; nothing changed and the asset stays PENDING. */
  | { status: "CLOSED" };

class UploadSettledElsewhere extends Error {}

interface PendingAsset {
  id: string;
  productId: string;
  lineageId: string;
  version: number;
  storageKey: string;
  mimeType: string;
  /** The row's stored size, fixed at reservation; above the multipart threshold the file has a session. */
  sizeBytes: number;
}

type Inspection =
  | { ok: true; durationSeconds: number | null }
  | { ok: false; reason: string }
  | { missing: true }
  | { changed: true };

/**
 * The structural verdict on one uploaded object, reading only its header and
 * ZIP directory, or for a video the boxes the MP4 probe walks. Every read is
 * fenced to the ETag the HEAD saw.
 */
export async function inspectUploadedObject(
  asset: PendingAsset,
): Promise<Inspection> {
  try {
    return await inspectOneVersion(asset);
  } catch (error) {
    if (error instanceof R2PreconditionFailedError) return { changed: true };
    throw error;
  }
}

async function inspectOneVersion(asset: PendingAsset): Promise<Inspection> {
  const bucket = digitalProductsBucket();
  const mime = asset.mimeType;
  if (!isDigitalProductMime(mime)) {
    return { ok: false, reason: "UNSUPPORTED_FILE_TYPE" };
  }
  const policy = mimePolicy(mime);

  const head = await headR2Object({ key: asset.storageKey, bucket });
  if (!head) return { missing: true };
  if (!head.etag) throw new Error("R2 HEAD response missing an ETag");
  const ifMatch = head.etag;
  if (
    head.contentLength > maxFileBytesFor(mime) ||
    head.contentLength !== asset.sizeBytes ||
    head.contentLength === 0
  ) {
    return { ok: false, reason: "SIZE_MISMATCH" };
  }

  const header = await getR2ObjectRange({
    key: asset.storageKey,
    bucket,
    start: 0,
    endInclusive: Math.min(HEADER_BYTES, head.contentLength) - 1,
    ifMatch,
  });
  if (!header) return { missing: true };
  const signature = checkFileSignature(header, mime);
  if (!signature.ok) {
    return {
      ok: false,
      reason: formatRejectReason(signature.problem, signature.detail),
    };
  }

  if (policy.zipContainer) {
    const zip = await inspectZip(
      async (start, endInclusive) => {
        const bytes = await getR2ObjectRange({
          key: asset.storageKey,
          bucket,
          start,
          endInclusive,
          ifMatch,
        });
        if (!bytes) throw new R2PreconditionFailedError(asset.storageKey);
        return bytes;
      },
      head.contentLength,
      { checkEntryTypes: policy.zipContainer === "archive" },
    );
    if (!zip.ok) {
      return {
        ok: false,
        reason: formatRejectReason(`ZIP_${zip.problem}`, zip.detail),
      };
    }
  }
  if (isDigitalProductVideo(mime)) {
    const signal = AbortSignal.timeout(PROBE_TIMEOUT_MS);
    const video = await probeMp4({
      size: head.contentLength,
      read: async (start, endInclusive) => {
        const bytes = await getR2ObjectRange({
          key: asset.storageKey,
          bucket,
          start,
          endInclusive,
          ifMatch,
          signal,
        });
        if (!bytes) throw new R2PreconditionFailedError(asset.storageKey);
        return bytes;
      },
    });
    if (!video.ok) {
      return {
        ok: false,
        reason: formatRejectReason(`VIDEO_${video.reason}`, video.codec),
      };
    }
    return { ok: true, durationSeconds: Math.round(video.durationSeconds) };
  }
  return { ok: true, durationSeconds: null };
}

/**
 * Verify a PENDING asset and settle it by CAS under the product row lock:
 * VERIFIED (superseding older versions of its lineage), or REJECTED with its
 * object deleted. A version older than one already verified, or one whose
 * lineage's current file was deleted, never becomes current. Only the current
 * and the previous version keep their objects; older ones are purged after commit.
 * A multipart file whose session was cancelled or aborted meanwhile settles nothing.
 */
export async function verifyDigitalProductAsset(
  asset: PendingAsset,
): Promise<AssetVerification> {
  const verdict = await inspectUploadedObject(asset);
  if ("missing" in verdict) return { status: "MISSING" };
  if ("changed" in verdict) return { status: "CHANGED" };
  const settled = await promote(asset, verdict).catch((error: unknown) => {
    // The session was cancelled or aborted first: the whole promotion rolled back.
    if (error instanceof UploadSettledElsewhere) return null;
    throw error;
  });
  if (!settled) return { status: "CLOSED" };
  const { outcome, stale } = settled;
  if (stale.length > 0) {
    // A failed delete keeps purgedAt null, so the storage sweep retries it.
    await purgeSupersededObjects(digitalProductsBucket(), stale, []).catch(
      () => 0,
    );
  }
  if (outcome.status === "REJECTED") {
    // A failed delete leaves the REJECTED row naming the key for the storage sweep.
    await deleteR2Object({
      key: asset.storageKey,
      bucket: digitalProductsBucket(),
    }).catch(() => undefined);
  }
  return outcome;
}

/** Settles the verdict under the product row lock; a multipart file that loses its session's claim throws `UploadSettledElsewhere`. */
function promote(
  asset: PendingAsset,
  verdict: Extract<Inspection, { ok: boolean }>,
) {
  return prisma.$transaction(
    async (
      tx,
    ): Promise<{
      outcome: AssetVerification;
      stale: { id: string; storageKey: string }[];
    }> => {
      await lockDigitalProductRow(tx, asset.productId);
      const newer = verdict.ok
        ? await tx.digitalProductAsset.findFirst({
            where: {
              lineageId: asset.lineageId,
              version: { gt: asset.version },
              status: { in: ["VERIFIED", "SUPERSEDED"] },
            },
            select: { id: true },
          })
        : null;
      // A replacement is promoted only while its lineage still has a current file.
      const headless =
        verdict.ok && !newer && asset.version > 1
          ? (await tx.digitalProductAsset.count({
              where: { lineageId: asset.lineageId, status: "VERIFIED" },
            })) === 0
          : false;
      const reason = !verdict.ok
        ? verdict.reason
        : newer
          ? "NEWER_VERSION_EXISTS"
          : headless
            ? "LINEAGE_DELETED"
            : null;
      const now = new Date();
      if (reason) {
        const rejected = await tx.digitalProductAsset.updateMany({
          where: { id: asset.id, status: "PENDING" },
          data: { status: "REJECTED", rejectReason: reason },
        });
        if (rejected.count === 1) {
          const session = await settleProductAssetUploadTx(
            tx,
            asset.id,
            "REJECTED",
          );
          // A multipart file is rejected only by winning its session's claim, as it is published.
          if (
            asset.sizeBytes > DIGITAL_PRODUCT_MULTIPART_THRESHOLD_BYTES &&
            session.count !== 1
          ) {
            throw new UploadSettledElsewhere();
          }
        }
        return {
          outcome:
            rejected.count === 1
              ? { status: "REJECTED", reason }
              : { status: "SETTLED" },
          stale: [],
        };
      }
      // Row-locks the still-PENDING asset; the one-verified-per-lineage index needs the old version retired first.
      const claimed = await tx.digitalProductAsset.updateMany({
        where: { id: asset.id, status: "PENDING" },
        data: {
          verifiedAt: now,
          durationSeconds: verdict.ok ? verdict.durationSeconds : null,
        },
      });
      if (claimed.count === 0)
        return { outcome: { status: "SETTLED" }, stale: [] };
      // The stored size fixes the upload mode: a multipart file is published only by winning its session's claim, even when the row is gone.
      if (asset.sizeBytes > DIGITAL_PRODUCT_MULTIPART_THRESHOLD_BYTES) {
        const done = await settleProductAssetUploadTx(tx, asset.id, "DONE");
        if (done.count !== 1) throw new UploadSettledElsewhere();
      }
      await tx.digitalProductAsset.updateMany({
        where: {
          lineageId: asset.lineageId,
          status: "VERIFIED",
          version: { lt: asset.version },
        },
        data: { status: "SUPERSEDED", supersededAt: now },
      });
      await tx.digitalProductAsset.updateMany({
        where: { id: asset.id, status: "PENDING" },
        data: { status: "VERIFIED" },
      });
      // Versions behind the one just superseded are retired; their objects go after commit.
      const stale = await tx.digitalProductAsset.findMany({
        where: {
          lineageId: asset.lineageId,
          status: "SUPERSEDED",
          purgedAt: null,
        },
        orderBy: { version: "desc" },
        skip: 1,
        select: { id: true, storageKey: true },
      });
      return { outcome: { status: "VERIFIED" }, stale };
    },
  );
}
