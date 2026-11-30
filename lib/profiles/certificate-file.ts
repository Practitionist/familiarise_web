import "server-only";

import prisma from "@/lib/prisma";
import {
  isUnerasedUser,
  lockUnerasedUserTx,
} from "@/lib/compliance/erasure/live-owner";
import { purgeExpertSurfaces } from "@/lib/data/public-cache";
import { FileRouteError } from "@/lib/documents/api-error";
import { verifyDirectUploadedObject } from "@/lib/documents/storage-verify";
import { reportSentryMessage } from "@/lib/observability/report";
import { UPLOAD_STAGING_BUCKET } from "@/lib/storage/bucket-policies";
import { normalizeDeclaredMime } from "@/lib/storage/sniff-mime";
import {
  discardPublished,
  discardStaged,
  isGrantKey,
  isKeyOfGrant,
  publishStaged,
  signStagedUpload,
  stagingKey,
} from "@/lib/storage/upload-staging";
import {
  deleteAsset,
  generateStorageFileName,
  removeObjects,
} from "@/lib/supabase-storage-core";
import type {
  CertificateCommitRequest,
  CertificateFileView,
  CertificateUploadUrlRequest,
} from "./certificate-file-contract";

/**
 * A certificate file on a certification: the browser PUTs it to private
 * staging at `documents/certifications/<userId>/<certificationId>/<uuid>.<ext>`;
 * the commit checks the staged bytes, copies them to a fresh key in the same
 * folder of `documents`, swaps the file columns by compare-and-swap on the
 * previous path, and only then deletes the staged and previous objects.
 */

const BUCKET = "documents";

/** The only folder a user's certificate files may live in. */
function certificateFolder(userId: string): string {
  return `certifications/${userId}/`;
}

/** The folder a certification's grants are minted in and its files published to. */
function certificationUploadFolder(
  userId: string,
  certificationId: string,
): string {
  return `${certificateFolder(userId)}${certificationId}`;
}

const fileSelect = {
  fileStoragePath: true,
  fileOriginalName: true,
  fileMimeType: true,
  fileSize: true,
} as const;

type FileColumns = {
  fileStoragePath: string | null;
  fileOriginalName: string | null;
  fileMimeType: string | null;
  fileSize: number | null;
};

/** The owner's view of the stored file; null when the certification has none. */
export function certificateFileView(
  row: FileColumns,
): CertificateFileView | null {
  if (!row.fileStoragePath) return null;
  return {
    originalName: row.fileOriginalName ?? "Certificate",
    mimeType: row.fileMimeType ?? "application/octet-stream",
    sizeBytes: row.fileSize ?? 0,
  };
}

/** The caller's own certification; another user's reads as not found. */
async function ownCertification(userId: string, certificationId: string) {
  return prisma.certification.findFirst({
    where: { id: certificationId, userId },
    select: fileSelect,
  });
}

/** The public profile shows a badge per file; its cached page is purged on change. */
async function purgeOwnerProfile(userId: string): Promise<void> {
  const profile = await prisma.consultantProfile.findUnique({
    where: { userId },
    select: { id: true },
  });
  if (profile) purgeExpertSurfaces(profile.id);
}

/** Signs a grant key in staging under the certification's own folder. */
export async function createCertificateUpload(
  userId: string,
  certificationId: string,
  body: CertificateUploadUrlRequest,
): Promise<{ uploadUrl: string; storagePath: string; mimeType: string }> {
  if (!(await ownCertification(userId, certificationId))) {
    throw new FileRouteError("NOT_FOUND");
  }
  const mimeType = normalizeDeclaredMime(body.mimeType);
  const storagePath = `${certificationUploadFolder(userId, certificationId)}/${generateStorageFileName(mimeType)}`;
  const signed = await signStagedUpload(
    BUCKET,
    storagePath,
    "createCertificateUpload",
  );
  if (!signed) throw new FileRouteError("STORAGE_UNAVAILABLE");
  return { uploadUrl: signed.signedUrl, storagePath, mimeType };
}

/**
 * Commits a staged certificate file onto the caller's certification. A replay
 * of the grant the row holds is answered before any storage read; a refused
 * staged object is deleted; a write this commit does not win deletes only the
 * copy it made and keeps the staged object.
 */
export async function commitCertificateFile(
  userId: string,
  certificationId: string,
  input: CertificateCommitRequest,
): Promise<CertificateFileView> {
  const replayOf = (row: FileColumns | null) =>
    row && isKeyOfGrant(row.fileStoragePath, input.storagePath)
      ? certificateFileView(row)
      : null;
  const folder = certificationUploadFolder(userId, certificationId);
  // Erasure purges the owner's certificate folders; an erased owner gets no replay answer and keeps no staged object.
  if (!(await isUnerasedUser(userId))) {
    if (isGrantKey(folder, input.storagePath)) {
      await discardStaged(BUCKET, input.storagePath);
    }
    throw new FileRouteError("NOT_FOUND");
  }
  const current = await ownCertification(userId, certificationId);
  if (!current) throw new FileRouteError("NOT_FOUND");
  const replay = replayOf(current);
  if (replay) return replay;

  if (!isGrantKey(folder, input.storagePath)) {
    throw new FileRouteError("INVALID_INPUT");
  }
  const verified = await verifyDirectUploadedObject({
    bucket: UPLOAD_STAGING_BUCKET,
    storagePath: stagingKey(BUCKET, input.storagePath),
    requiredPrefix: stagingKey(BUCKET, `${folder}/`),
    claimedMimeType: normalizeDeclaredMime(input.mimeType),
  });
  if (!verified.ok) throw new FileRouteError(verified.code);
  const key = await publishStaged(
    BUCKET,
    input.storagePath,
    "commitCertificateFile",
  );
  if (!key) throw new FileRouteError("STORAGE_UNAVAILABLE");

  const next = {
    fileStoragePath: key,
    fileOriginalName: input.originalName,
    fileMimeType: verified.mimeType,
    fileSize: verified.fileSize,
  };
  // Only this commit knows its fresh key, so no other row can hold it.
  let count: number | null;
  try {
    // Under the owner's share lock, so the swap never lands on a user erasure has scrubbed.
    count = await prisma.$transaction(async (tx) => {
      if (!(await lockUnerasedUserTx(tx, userId))) return null;
      const swapped = await tx.certification.updateMany({
        where: {
          id: certificationId,
          userId,
          fileStoragePath: current.fileStoragePath,
          user: { erasedAt: null },
        },
        data: next,
      });
      return swapped.count;
    });
  } catch (error) {
    await discardPublished(BUCKET, key);
    throw error;
  }
  if (count === null) {
    // Erasure purges this folder; a refused commit removes its own copies and nothing else.
    await discardPublished(BUCKET, key);
    await discardStaged(BUCKET, input.storagePath);
    throw new FileRouteError("NOT_FOUND");
  }
  if (count !== 1) {
    await discardPublished(BUCKET, key);
    const now = await ownCertification(userId, certificationId);
    const view = replayOf(now);
    if (view) return view;
    throw new FileRouteError(now ? "SUPERSEDED" : "NOT_FOUND");
  }
  await purgeOwnerProfile(userId);
  await discardStaged(BUCKET, input.storagePath);

  const previous = current.fileStoragePath;
  if (previous?.startsWith(certificateFolder(userId))) {
    if (!(await deleteAsset(BUCKET, previous))) {
      reportSentryMessage("Previous certificate file was not removed", {
        subsystem: "storage",
        op: "commitCertificateFile",
        level: "warning",
        extra: { bucket: BUCKET, path: previous },
      });
    }
  }
  return {
    originalName: next.fileOriginalName,
    mimeType: next.fileMimeType,
    sizeBytes: next.fileSize,
  };
}

/**
 * Clears the certification's file columns in one compare-and-swap, then
 * deletes the object; a failed delete is reported and left to the orphan sweep.
 */
export async function removeCertificateFile(
  userId: string,
  certificationId: string,
): Promise<{ removed: boolean }> {
  const current = await ownCertification(userId, certificationId);
  if (!current) throw new FileRouteError("NOT_FOUND");
  const path = current.fileStoragePath;
  if (!path) return { removed: false };
  const { count } = await prisma.certification.updateMany({
    where: { id: certificationId, userId, fileStoragePath: path },
    data: {
      fileStoragePath: null,
      fileOriginalName: null,
      fileMimeType: null,
      fileSize: null,
    },
  });
  if (count !== 1) throw new FileRouteError("SUPERSEDED");
  if (!(await deleteAsset(BUCKET, path))) {
    reportSentryMessage("Removed certificate file was not deleted", {
      subsystem: "storage",
      op: "removeCertificateFile",
      level: "warning",
      extra: { bucket: BUCKET, path },
    });
  }
  await purgeOwnerProfile(userId);
  return { removed: true };
}

/**
 * Deletes the files of certifications a background write removed; run after
 * its transaction commits. An object that survives is unreferenced, so the
 * orphan sweep removes it.
 */
export async function deleteRemovedCertificateFiles(
  paths: readonly string[],
): Promise<void> {
  if (paths.length === 0) return;
  if (await removeObjects(BUCKET, [...paths])) return;
  reportSentryMessage("Removed certifications' files were not deleted", {
    subsystem: "storage",
    op: "deleteRemovedCertificateFiles",
    level: "warning",
    extra: { bucket: BUCKET, count: paths.length },
  });
}
