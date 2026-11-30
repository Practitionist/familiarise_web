import "server-only";

import { Prisma, type ProfileVerificationDocument } from "@prisma/client";
import { NextResponse } from "next/server";
import { z } from "zod";

import prisma from "@/lib/prisma";
import {
  isUnerasedUser,
  lockUnerasedUserTx,
} from "@/lib/compliance/erasure/live-owner";
import { withSerializableRetry } from "@/lib/db/serializable-retry";
import { verifyDirectUploadedObject } from "@/lib/documents/storage-verify";
import { UPLOAD_STAGING_BUCKET } from "@/lib/storage/bucket-policies";
import { normalizeDeclaredMime } from "@/lib/storage/sniff-mime";
import {
  discardPublished,
  discardStaged,
  grantKeyPrefix,
  isGrantKey,
  publishStaged,
  stagingKey,
} from "@/lib/storage/upload-staging";
import {
  canUploadVerificationDoc,
  type OnboardingStateUser,
} from "@/utils/onboarding-shared";
import {
  decideUploadAdmission,
  documentDownloadPath,
  loadUploadCounters,
  type UploadRefusal,
} from "./documents";

/**
 * Presign-then-commit for verification documents. The browser PUTs the file
 * to staging under `documents/verification/<userId>/`; the commit checks the
 * staged bytes, copies them to a fresh key in `documents` and writes the row
 * under a Serializable admission recheck, so the quotas hold against parallel uploads.
 */

const VERIFICATION_DOCUMENT_MIME_TYPES = [
  "image/png",
  "image/jpeg",
  "image/jpg",
  "image/webp",
  "application/pdf",
] as const;
const VERIFICATION_DOCUMENT_MAX_BYTES = 10 * 1024 * 1024;

const declaredFile = {
  originalName: z.string().trim().min(1).max(255),
  mimeType: z.enum(VERIFICATION_DOCUMENT_MIME_TYPES),
  onboarding: z.boolean().optional(),
};

export const VerificationUploadUrlSchema = z.object({
  ...declaredFile,
  fileSize: z.number().int().positive().max(VERIFICATION_DOCUMENT_MAX_BYTES),
});

export const VerificationCommitSchema = z.object({
  ...declaredFile,
  storagePath: z.string().trim().min(1).max(512),
  description: z.string().trim().max(2000).nullish(),
});
type VerificationCommitInput = z.infer<typeof VerificationCommitSchema>;

/** The only folder a user's verification uploads may live in. */
export function verificationFolder(userId: string): string {
  return `verification/${userId}`;
}

/** The legacy `{ success: false, error, code }` refusal the verification uploader reads. */
export function verificationRefusal(
  status: number,
  error: string,
  code?: string,
): NextResponse {
  return NextResponse.json(
    { success: false, error, ...(code ? { code } : {}) },
    { status, headers: { "Cache-Control": "private, no-store" } },
  );
}

/** Uploads are for expert profiles; the wizard may upload before its profile exists. */
export async function verificationUploadGate(
  user: OnboardingStateUser & { id: string },
  isOnboarding: boolean,
): Promise<NextResponse | null> {
  const profile = await prisma.consultantProfile.findUnique({
    where: { userId: user.id },
    select: { id: true },
  });
  if (
    canUploadVerificationDoc({
      isOnboardingMode: isOnboarding,
      hasConsultantProfile: profile !== null,
      user,
    })
  ) {
    return null;
  }
  return verificationRefusal(403, NOT_AN_EXPERT);
}

/** The quota and outstanding-upload refusal for `incomingBytes`, before any storage write. */
export async function preflightAdmission(
  userId: string,
  incomingBytes: number,
): Promise<UploadRefusal | null> {
  return decideUploadAdmission({
    incomingBytes,
    ...(await loadUploadCounters(prisma, userId, null)),
    linkingToRequest: false,
  });
}

class UploadRefusedError extends Error {
  constructor(readonly refusal: UploadRefusal) {
    super(refusal.code);
  }
}

/** The uploader was erased while the commit was in flight. */
class UploaderErasedError extends Error {}

const NOT_AN_EXPERT = "Verification uploads are for expert profiles.";

const VERIFY_REFUSAL: Record<
  Exclude<
    Awaited<ReturnType<typeof verifyDirectUploadedObject>>,
    { ok: true }
  >["code"],
  { status: number; error: string }
> = {
  INVALID_INPUT: { status: 400, error: "That upload doesn't belong to you." },
  STORAGE_MISSING: {
    status: 404,
    error: "The upload didn't reach storage. Try again.",
  },
  STORAGE_UNAVAILABLE: {
    status: 503,
    error: "Document storage is unavailable. Try again in a minute.",
  },
  FILE_TOO_LARGE: { status: 400, error: "File size exceeds 10MB limit" },
  UNSUPPORTED_FILE_TYPE: {
    status: 400,
    error:
      "The file's contents do not match its type. Upload a real PDF, PNG, JPG or WEBP.",
  },
};

export type VerificationCommitOutcome =
  | { ok: true; document: ProfileVerificationDocument }
  | { ok: false; response: NextResponse };

/**
 * Checks the staged object, publishes it under a fresh key and writes its
 * row. A replay of a committed grant returns that row before any storage
 * call; a refused staged object is deleted, and a failed write deletes only
 * the fresh copy so the staged object stays for a retry.
 */
export async function commitVerificationUpload(
  userId: string,
  input: VerificationCommitInput,
): Promise<VerificationCommitOutcome> {
  const folder = verificationFolder(userId);
  if (!isGrantKey(folder, input.storagePath)) {
    const refusal = VERIFY_REFUSAL.INVALID_INPUT;
    return {
      ok: false,
      response: verificationRefusal(refusal.status, refusal.error),
    };
  }
  if (!(await isUnerasedUser(userId))) {
    await discardStaged("documents", input.storagePath);
    return { ok: false, response: verificationRefusal(403, NOT_AN_EXPERT) };
  }
  const ofGrant = {
    uploadedByUserId: userId,
    storagePath: { startsWith: grantKeyPrefix(input.storagePath) },
  };
  const committed = await prisma.profileVerificationDocument.findFirst({
    where: ofGrant,
  });
  if (committed) return { ok: true, document: committed };

  const verified = await verifyDirectUploadedObject({
    bucket: UPLOAD_STAGING_BUCKET,
    storagePath: stagingKey("documents", input.storagePath),
    requiredPrefix: stagingKey("documents", `${folder}/`),
    claimedMimeType: normalizeDeclaredMime(input.mimeType),
  });
  if (!verified.ok) {
    const refusal = VERIFY_REFUSAL[verified.code];
    return {
      ok: false,
      response: verificationRefusal(refusal.status, refusal.error),
    };
  }
  const key = await publishStaged(
    "documents",
    input.storagePath,
    "commitVerificationUpload",
  );
  if (!key) {
    const refusal = VERIFY_REFUSAL.STORAGE_UNAVAILABLE;
    return {
      ok: false,
      response: verificationRefusal(refusal.status, refusal.error),
    };
  }

  let document: ProfileVerificationDocument;
  try {
    document = await withSerializableRetry(() =>
      prisma.$transaction(
        async (tx) => {
          // Erasure deletes the uploader's documents; a row never lands after its scrub.
          if (!(await lockUnerasedUserTx(tx, userId))) {
            throw new UploaderErasedError();
          }
          const admission = decideUploadAdmission({
            incomingBytes: verified.fileSize,
            ...(await loadUploadCounters(tx, userId, null)),
            linkingToRequest: false,
          });
          if (admission) throw new UploadRefusedError(admission);
          // A retried overlapping commit of this grant returns the row the other wrote.
          const replayed = await tx.profileVerificationDocument.findFirst({
            where: ofGrant,
          });
          if (replayed) return replayed;
          const created = await tx.profileVerificationDocument.create({
            data: {
              uploadedByUserId: userId,
              verificationId: null,
              fileName: key.slice(key.lastIndexOf("/") + 1),
              originalName: input.originalName,
              fileSize: verified.fileSize,
              mimeType: verified.mimeType,
              fileUrl: "",
              storagePath: key,
              description: input.description || undefined,
            },
          });
          // The stored link is the ACL'd download route, never a signed URL.
          return tx.profileVerificationDocument.update({
            where: { id: created.id },
            data: { fileUrl: documentDownloadPath(created.id) },
          });
        },
        { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
      ),
    );
  } catch (error) {
    // Only this commit knows its fresh key; a refusal also ends the staged object.
    await discardPublished("documents", key);
    if (error instanceof UploaderErasedError) {
      await discardStaged("documents", input.storagePath);
      return { ok: false, response: verificationRefusal(403, NOT_AN_EXPERT) };
    }
    if (error instanceof UploadRefusedError) {
      await discardStaged("documents", input.storagePath);
      return {
        ok: false,
        response: verificationRefusal(
          400,
          error.refusal.message,
          error.refusal.code,
        ),
      };
    }
    throw error;
  }
  if (document.storagePath !== key) await discardPublished("documents", key);
  await discardStaged("documents", input.storagePath);
  return { ok: true, document };
}

/** The success body the verification uploader reads. */
export function committedDocumentBody(document: ProfileVerificationDocument) {
  return {
    success: true,
    data: {
      id: document.id,
      fileName: document.fileName,
      originalName: document.originalName,
      fileSize: document.fileSize,
      mimeType: document.mimeType,
      fileUrl: document.fileUrl,
      storagePath: document.storagePath,
      description: document.description,
      status: "uploaded",
      isOnboardingUpload: false,
    },
  };
}
