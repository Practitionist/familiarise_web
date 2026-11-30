import "server-only";

import { Prisma } from "@prisma/client";

import prisma from "@/lib/prisma";
import { lockUnerasedUserTx } from "@/lib/compliance/erasure/live-owner";
import { purgeExpertSurfaces } from "@/lib/data/public-cache";
import { FileRouteError } from "@/lib/documents/api-error";
import { verifyDirectUploadedObject } from "@/lib/documents/storage-verify";
import {
  reportSentryError,
  reportSentryMessage,
} from "@/lib/observability/report";
import { normalizeDeclaredMime } from "@/lib/storage/sniff-mime";
import {
  deleteAsset,
  ensureBucketExists,
  generateStorageFileName,
  removeObjects,
  supabaseAdmin,
} from "@/lib/supabase-storage-core";
import type {
  CertificateCommitRequest,
  CertificateFileView,
  CertificateUploadUrlRequest,
} from "./certificate-file-contract";

/**
 * A certificate file on a certification: the browser PUTs it to the private
 * `documents` bucket under `certifications/<userId>/<certificationId>/`; the
 * commit checks the stored bytes, swaps the file columns by compare-and-swap
 * on the previous path, and only then deletes the previous object.
 */

const BUCKET = "documents";

/** The only folder a user's certificate files may live in. */
function certificateFolder(userId: string): string {
  return `certifications/${userId}/`;
}

/** The folder a certification's new uploads are minted in and committed from. */
function certificationUploadFolder(
  userId: string,
  certificationId: string,
): string {
  return `${certificateFolder(userId)}${certificationId}/`;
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

/** Deletes an uncommitted upload in the caller's folder; a path any row names is kept. */
async function discardUpload(
  userId: string,
  storagePath: string,
): Promise<void> {
  if (
    !storagePath.startsWith(certificateFolder(userId)) ||
    storagePath.includes("..")
  ) {
    return;
  }
  const named = await prisma.certification.count({
    where: { fileStoragePath: storagePath },
  });
  if (named === 0) await deleteAsset(BUCKET, storagePath).catch(() => false);
}

/** Mints a signed upload URL for a fresh key in the caller's folder. */
export async function createCertificateUpload(
  userId: string,
  certificationId: string,
  body: CertificateUploadUrlRequest,
): Promise<{ uploadUrl: string; storagePath: string; mimeType: string }> {
  if (!(await ownCertification(userId, certificationId))) {
    throw new FileRouteError("NOT_FOUND");
  }
  if (!supabaseAdmin || !(await ensureBucketExists(BUCKET))) {
    throw new FileRouteError("STORAGE_UNAVAILABLE");
  }
  const mimeType = normalizeDeclaredMime(body.mimeType);
  const storagePath = `${certificationUploadFolder(userId, certificationId)}${generateStorageFileName(mimeType)}`;
  const { data, error } = await supabaseAdmin.storage
    .from(BUCKET)
    .createSignedUploadUrl(storagePath, { upsert: false });
  if (error || !data?.signedUrl) {
    reportSentryError(error ?? new Error("No signed upload URL"), {
      subsystem: "storage",
      op: "createCertificateUpload",
    });
    throw new FileRouteError("STORAGE_UNAVAILABLE");
  }
  return { uploadUrl: data.signedUrl, storagePath, mimeType };
}

/**
 * Commits an uploaded certificate file onto the caller's certification. A
 * path a row already holds is answered from that row before any storage read;
 * a refused fresh object is deleted unless a row names it.
 */
export async function commitCertificateFile(
  userId: string,
  certificationId: string,
  input: CertificateCommitRequest,
): Promise<CertificateFileView> {
  const current = await ownCertification(userId, certificationId);
  if (!current) {
    await discardUpload(userId, input.storagePath);
    throw new FileRouteError("NOT_FOUND");
  }
  const committed = certificateFileView(current);
  if (current.fileStoragePath === input.storagePath && committed) {
    return committed;
  }

  const folder = certificationUploadFolder(userId, certificationId);
  if (
    !input.storagePath.startsWith(folder) ||
    input.storagePath.includes("..")
  ) {
    throw new FileRouteError("INVALID_INPUT");
  }
  const holder = await prisma.certification.findFirst({
    where: { fileStoragePath: input.storagePath },
    select: { id: true, ...fileSelect },
  });
  if (holder) {
    const view = holder.id === certificationId && certificateFileView(holder);
    if (view) return view;
    throw new FileRouteError("SUPERSEDED");
  }

  const verified = await verifyDirectUploadedObject({
    bucket: BUCKET,
    storagePath: input.storagePath,
    requiredPrefix: folder,
    claimedMimeType: normalizeDeclaredMime(input.mimeType),
  });
  if (!verified.ok) throw new FileRouteError(verified.code);

  const next = {
    fileStoragePath: input.storagePath,
    fileOriginalName: input.originalName,
    fileMimeType: verified.mimeType,
    fileSize: verified.fileSize,
  };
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
    // Another certification committed this path after the lookup: the same conflict.
    if (
      error instanceof Prisma.PrismaClientKnownRequestError &&
      error.code === "P2002"
    ) {
      throw new FileRouteError("SUPERSEDED");
    }
    throw error;
  }
  if (count === null) {
    await discardUpload(userId, input.storagePath);
    throw new FileRouteError("NOT_FOUND");
  }
  if (count !== 1) {
    const now = await ownCertification(userId, certificationId);
    const view = now && certificateFileView(now);
    if (now?.fileStoragePath === input.storagePath && view) return view;
    await discardUpload(userId, input.storagePath);
    throw new FileRouteError(now ? "SUPERSEDED" : "NOT_FOUND");
  }
  await purgeOwnerProfile(userId);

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
 * Deletes the certification's file object, then clears its columns by
 * compare-and-swap. A failed object delete keeps the columns so it can be retried.
 */
export async function removeCertificateFile(
  userId: string,
  certificationId: string,
): Promise<{ removed: boolean }> {
  const current = await ownCertification(userId, certificationId);
  if (!current) throw new FileRouteError("NOT_FOUND");
  const path = current.fileStoragePath;
  if (!path) return { removed: false };
  if (!(await deleteAsset(BUCKET, path))) {
    throw new FileRouteError("STORAGE_UNAVAILABLE");
  }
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
