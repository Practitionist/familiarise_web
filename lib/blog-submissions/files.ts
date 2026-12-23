import "server-only";

import type { BlogSubmissionFile, Prisma } from "@prisma/client";

import {
  isUnerasedUser,
  lockUnerasedUserTx,
} from "@/lib/compliance/erasure/live-owner";
import { FileRouteError } from "@/lib/documents/api-error";
import type { FileAccessOutcome } from "@/lib/documents/file-access";
import { reportSentryMessage } from "@/lib/observability/report";
import prisma from "@/lib/prisma";
import { BLOG_SUBMISSIONS_BUCKET } from "@/lib/storage/bucket-policies";
import {
  discardStaged,
  grantKeyPrefix,
  isGrantKey,
  settlePublishedWrite,
  signStagedUpload,
  withStagedClaim,
  type StagedClaim,
} from "@/lib/storage/upload-staging";
import {
  deleteAsset,
  generateStorageFileName,
} from "@/lib/supabase-storage-core";
import { isArticleContent } from "./article-bytes";
import {
  BLOG_FILE_MAX_BYTES,
  BLOG_SUBMISSION_ENDPOINTS,
  MAX_PENDING_FILES,
  blogFileMimeType,
  type BlogFileCommitRequest,
  type BlogFileUploadUrlRequest,
  type BlogFileUploadUrlResponse,
  type BlogFileView,
} from "./contract";
import { blogSubmissionFolder } from "./folder";
import { approvedAuthor } from "./submit";

/**
 * The files of a blog submission. The browser PUTs each one to private staging; the commit checks a
 * private claim's bytes, copies it to a fresh key in the submissions bucket and writes an unlinked row,
 * which a submission links.
 */

const BUCKET = BLOG_SUBMISSIONS_BUCKET;
const CLAIM_READ_SECONDS = 60;

export const BLOG_FILE_SELECT = {
  id: true,
  kind: true,
  originalName: true,
  mimeType: true,
  fileSize: true,
  round: true,
} satisfies Prisma.BlogSubmissionFileSelect;

/** A file as the pages read it; the storage key stays on the server. */
export function blogFileView(
  file: Pick<BlogSubmissionFile, keyof typeof BLOG_FILE_SELECT>,
): BlogFileView {
  return {
    id: file.id,
    kind: file.kind,
    originalName: file.originalName,
    mimeType: file.mimeType,
    fileSize: file.fileSize,
    round: file.round,
    downloadUrl: BLOG_SUBMISSION_ENDPOINTS.download(file.id),
  };
}

const pendingOf = (userId: string) => ({
  uploadedByUserId: userId,
  submissionId: null,
});

async function requireAuthor(userId: string): Promise<void> {
  if (!(await approvedAuthor(prisma, userId))) {
    throw new FileRouteError("FORBIDDEN");
  }
}

function requireMimeType(
  file: Pick<BlogFileUploadUrlRequest, "kind" | "originalName">,
): string {
  const mimeType = blogFileMimeType(file.kind, file.originalName);
  if (!mimeType) throw new FileRouteError("UNSUPPORTED_FILE_TYPE");
  return mimeType;
}

/** Signs a staging upload under the author's own folder. */
export async function createBlogFileUpload(
  userId: string,
  input: BlogFileUploadUrlRequest,
): Promise<BlogFileUploadUrlResponse> {
  const mimeType = requireMimeType(input);
  if (input.fileSize > BLOG_FILE_MAX_BYTES[input.kind]) {
    throw new FileRouteError("FILE_TOO_LARGE");
  }
  await requireAuthor(userId);
  const pending = await prisma.blogSubmissionFile.count({
    where: pendingOf(userId),
  });
  if (pending >= MAX_PENDING_FILES) {
    throw new FileRouteError("DOCUMENT_LIMIT_REACHED");
  }
  const storagePath = `${blogSubmissionFolder(userId)}/${generateStorageFileName(mimeType)}`;
  const signed = await signStagedUpload(BUCKET, storagePath, "blog-file-url");
  if (!signed) throw new FileRouteError("STORAGE_UNAVAILABLE");
  return { uploadUrl: signed.signedUrl, storagePath, mimeType };
}

/** The claim's whole content; null when it cannot be read, which proves nothing about the file. */
async function readClaim(claim: StagedClaim): Promise<Uint8Array | null> {
  const url = await claim.signRead(CLAIM_READ_SECONDS);
  if (!url) return null;
  try {
    const res = await fetch(url);
    return res.ok ? new Uint8Array(await res.arrayBuffer()) : null;
  } catch {
    return null;
  }
}

/** Checks the claim's size, first bytes and, for an article, its whole content; a refused upload leaves staging. */
async function checkClaim(
  claim: StagedClaim,
  input: BlogFileCommitRequest,
  mimeType: string,
) {
  const verified = await claim.verify(mimeType);
  if (!verified.ok) throw new FileRouteError(verified.code);
  const refuse = async (code: "FILE_TOO_LARGE" | "UNSUPPORTED_FILE_TYPE") => {
    await discardStaged(BUCKET, input.storagePath);
    return new FileRouteError(code);
  };
  if (verified.fileSize > BLOG_FILE_MAX_BYTES[input.kind]) {
    throw await refuse("FILE_TOO_LARGE");
  }
  if (input.kind === "ARTICLE") {
    const bytes = await readClaim(claim);
    if (!bytes) throw new FileRouteError("STORAGE_UNAVAILABLE");
    if (!isArticleContent(mimeType, bytes)) {
      throw await refuse("UNSUPPORTED_FILE_TYPE");
    }
  }
  return verified;
}

/**
 * Commits a staged file as an unlinked row. A replay of a committed grant returns its row before any
 * storage call; a refused staged object is deleted, and a write of unknown outcome keeps both copies.
 */
export async function commitBlogFile(
  userId: string,
  input: BlogFileCommitRequest,
): Promise<BlogFileView> {
  if (!isGrantKey(blogSubmissionFolder(userId), input.storagePath)) {
    throw new FileRouteError("INVALID_INPUT");
  }
  if (!(await isUnerasedUser(userId))) {
    await discardStaged(BUCKET, input.storagePath);
    throw new FileRouteError("FORBIDDEN");
  }
  await requireAuthor(userId);
  const ofGrant = {
    uploadedByUserId: userId,
    storagePath: { startsWith: grantKeyPrefix(input.storagePath) },
  };
  const committed = await prisma.blogSubmissionFile.findFirst({
    where: ofGrant,
  });
  if (committed) return blogFileView(committed);

  const mimeType = requireMimeType(input);
  const { verified, copy } = await withStagedClaim(
    BUCKET,
    input.storagePath,
    "commitBlogFile",
    async (claim) => {
      const verified = await checkClaim(claim, input, mimeType);
      const copy = await claim.publish();
      if (!copy) throw new FileRouteError("STORAGE_UNAVAILABLE");
      return { verified, copy };
    },
  );

  const row = await settlePublishedWrite(
    copy,
    [FileRouteError],
    () =>
      prisma.$transaction(async (tx) => {
        // Serialises this author's commits, so the cap holds, and an erasure deletes every row written before it.
        if (!(await lockUnerasedUserTx(tx, userId, "write"))) {
          throw new FileRouteError("FORBIDDEN");
        }
        const replayed = await tx.blogSubmissionFile.findFirst({
          where: ofGrant,
        });
        if (replayed) return replayed;
        const pending = await tx.blogSubmissionFile.count({
          where: pendingOf(userId),
        });
        if (pending >= MAX_PENDING_FILES) {
          throw new FileRouteError("DOCUMENT_LIMIT_REACHED");
        }
        return tx.blogSubmissionFile.create({
          data: {
            kind: input.kind,
            originalName: input.originalName,
            mimeType: verified.mimeType,
            fileSize: verified.fileSize,
            storagePath: copy.key,
            uploadedByUserId: userId,
          },
        });
      }),
    (written) => (written.storagePath === copy.key ? "written" : "replayed"),
  );
  return blogFileView(row);
}

/** The author removes a file they have not submitted; anything else reads as not found. */
export async function removePendingBlogFile(
  userId: string,
  fileId: string,
): Promise<void> {
  const where = { id: fileId, ...pendingOf(userId) };
  const file = await prisma.blogSubmissionFile.findFirst({
    where,
    select: { storagePath: true },
  });
  // The row goes first, under the same filter, so a submission that links it meanwhile keeps both.
  const gone = file
    ? await prisma.blogSubmissionFile.deleteMany({ where })
    : { count: 0 };
  if (!file || gone.count === 0) throw new FileRouteError("NOT_FOUND");
  if (!(await deleteAsset(BUCKET, file.storagePath))) {
    // The storage reconciler removes an object no row names.
    reportSentryMessage("Removed blog file was not deleted", {
      subsystem: "storage",
      op: "removePendingBlogFile",
      level: "warning",
      extra: { bucket: BUCKET, path: file.storagePath },
    });
  }
}

/** One file for its uploader, or for a reviewer once it is submitted; anyone else reads not found. */
export async function authorizeBlogFile(
  viewer: { id: string; isReviewer: boolean },
  fileId: string,
): Promise<FileAccessOutcome> {
  const file = await prisma.blogSubmissionFile.findUnique({
    where: { id: fileId },
    select: {
      storagePath: true,
      originalName: true,
      mimeType: true,
      submissionId: true,
      uploadedByUserId: true,
    },
  });
  const isOwner = file?.uploadedByUserId === viewer.id;
  const isReviewed = viewer.isReviewer && !!file?.submissionId;
  if (!file || (!isOwner && !isReviewed)) {
    return {
      ok: false,
      code: "NOT_FOUND",
      viewerIsUploader: false,
      appointmentId: null,
    };
  }
  return {
    ok: true,
    file: {
      bucket: BUCKET,
      storagePath: file.storagePath,
      originalName: file.originalName,
      mimeType: file.mimeType,
      // Never opened inline: the link always downloads.
      previewable: false,
      viewerIsUploader: isOwner,
      viewerRole: isOwner ? "consultant" : "consultee",
      appointmentId: null,
    },
  };
}
