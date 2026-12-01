import "server-only";

import prisma from "@/lib/prisma";
import {
  isUnerasedUser,
  lockUnerasedUserTx,
} from "@/lib/compliance/erasure/live-owner";
import { purgeExpertSurfaces } from "@/lib/data/public-cache";
import { FileRouteError } from "@/lib/documents/api-error";
import { reportSentryMessage } from "@/lib/observability/report";
import { normalizeDeclaredMime } from "@/lib/storage/sniff-mime";
import {
  discardStaged,
  isGrantKey,
  isKeyOfGrant,
  settlePublishedWrite,
  signStagedUpload,
  withStagedClaim,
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
 * the commit checks a private claim copy's bytes, copies the claim to a fresh key in the same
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
 * of the grant the row holds is answered before any storage read and purges
 * the public profile again, since the attempt that wrote it may have stopped first; a refused
 * staged object is deleted; a write this commit does not win deletes only the
 * copy it made, and a write of unknown outcome keeps it; both keep the staged object.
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
  if (replay) {
    await purgeOwnerProfile(userId);
    return replay;
  }

  if (!isGrantKey(folder, input.storagePath)) {
    throw new FileRouteError("INVALID_INPUT");
  }
  const published = await withStagedClaim(
    BUCKET,
    input.storagePath,
    "commitCertificateFile",
    async (claim) => {
      const verified = await claim.verify(
        normalizeDeclaredMime(input.mimeType),
      );
      if (!verified.ok) throw new FileRouteError(verified.code);
      const copy = await claim.publish();
      if (!copy) throw new FileRouteError("STORAGE_UNAVAILABLE");
      return { verified, copy };
    },
  );
  const { verified, copy } = published;

  const next = {
    fileStoragePath: copy.key,
    fileOriginalName: input.originalName,
    fileMimeType: verified.mimeType,
    fileSize: verified.fileSize,
  };
  // Only this commit knows its fresh key. The swap holds the owner's share lock; an erased
  // owner is refused inside the transaction, so its copy and its staged object both go.
  const { count } = await settlePublishedWrite(
    copy,
    [FileRouteError],
    () =>
      prisma.$transaction(async (tx) => {
        if (!(await lockUnerasedUserTx(tx, userId))) {
          throw new FileRouteError("NOT_FOUND");
        }
        return tx.certification.updateMany({
          where: {
            id: certificationId,
            userId,
            fileStoragePath: current.fileStoragePath,
            user: { erasedAt: null },
          },
          data: next,
        });
      }),
    (result) => (result.count === 1 ? "written" : "lost"),
  );
  if (count !== 1) {
    const now = await ownCertification(userId, certificationId);
    const view = replayOf(now);
    if (view) {
      await purgeOwnerProfile(userId);
      return view;
    }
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
 * Clears the certification's file columns in one compare-and-swap, then
 * deletes the object; a failed delete is reported and left to the orphan sweep.
 * A certification with no file still purges, since a removal may have stopped before its purge.
 */
export async function removeCertificateFile(
  userId: string,
  certificationId: string,
): Promise<{ removed: boolean }> {
  const current = await ownCertification(userId, certificationId);
  if (!current) throw new FileRouteError("NOT_FOUND");
  const path = current.fileStoragePath;
  if (!path) {
    await purgeOwnerProfile(userId);
    return { removed: false };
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
