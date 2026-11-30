import "server-only";

import { randomUUID } from "node:crypto";
import * as Sentry from "@sentry/nextjs";
import type { AppointmentDocument } from "@prisma/client";
import { z } from "zod";

import prisma, { type PrismaLike } from "@/lib/prisma";
import { UPLOAD_STAGING_BUCKET } from "@/lib/storage/bucket-policies";
import {
  discardPublished,
  discardStaged,
  grantKeyPrefix,
  isGrantKey,
  publishStaged,
  stagingKey,
} from "@/lib/storage/upload-staging";
import { FileRouteError } from "./api-error";
import {
  documentWriteRefusal,
  resolveDocumentParty,
  type DocumentParty,
} from "./document-party";
import {
  ThreadSlotError,
  resolveDocumentThreadSlot,
  withVersionConflictRetry,
} from "./document-review";
import { MAX_FILE_BYTES, validateUploadFile } from "./file-policy";
import { verifyDirectUploadedObject } from "./storage-verify";
import { getDocumentViewerUrl } from "./urls";

/**
 * Presign-then-commit for session documents. The browser PUTs bytes to
 * staging; the commit checks the staged object, copies it to a fresh key in
 * `documents` and writes the row under the booking's `FOR UPDATE` lock,
 * re-resolving the party and the window on `tx`.
 */

const fileFields = {
  originalName: z.string().trim().min(1).max(255),
  mimeType: z.string().trim().max(120),
  fileSize: z.number().int().nonnegative(),
  parentDocumentId: z.string().trim().min(1).nullish(),
};

export const UploadUrlRequestSchema = z.object(fileFields);

export const DocumentCommitSchema = z.object({
  ...fileFields,
  storagePath: z.string().trim().min(1),
  description: z.string().trim().max(2000).nullish(),
});
export type DocumentCommitInput = z.infer<typeof DocumentCommitSchema>;

/** The verified upload a reply or a commit persists. */
export const UploadedFileSchema = z.object({
  storagePath: z.string().trim().min(1),
  originalName: z.string().trim().min(1).max(255),
  mimeType: z.string().trim().max(120),
  fileSize: z.number().int().positive().max(MAX_FILE_BYTES),
});
export type UploadedFile = z.infer<typeof UploadedFileSchema>;

/** Applies the shared file policy to declared metadata; returns the resolved type. */
export function checkDeclaredFile(file: {
  originalName: string;
  mimeType: string;
  fileSize: number;
}): string {
  const policy = validateUploadFile({
    size: file.fileSize,
    type: file.mimeType,
    name: file.originalName,
  });
  if (!policy.ok) throw new FileRouteError(policy.code);
  return policy.mimeType;
}

/** Each side uploads under its own folder; the commit only accepts that prefix. */
export function documentFolder(party: DocumentParty): string {
  const { booking } = party;
  return party.role === "expert"
    ? `appointments/${booking.id}/consultant-${booking.expert.profileId}`
    : `appointments/${booking.id}/consultee-${booking.learner.profileId}`;
}

/** Commits take only a grant key minted for this party's folder, never a published key. */
export function requirePartyGrant(party: DocumentParty, storagePath: string) {
  if (!isGrantKey(documentFolder(party), storagePath)) {
    throw new FileRouteError("INVALID_INPUT");
  }
}

/** Where a live row holds a key of this grant: the grant key itself or one published from it. */
export function ofGrant(storagePath: string) {
  return { startsWith: grantKeyPrefix(storagePath) };
}

/**
 * Checks the staged object belongs to this party and matches its declared
 * type (a refused one is deleted from staging), then copies it to a fresh key
 * the caller writes or discards.
 */
export async function publishPartyUpload(
  party: DocumentParty,
  file: UploadedFile,
): Promise<{
  fileName: string;
  fileSize: number;
  mimeType: string;
  key: string;
}> {
  const mimeType = checkDeclaredFile(file);
  const verified = await verifyDirectUploadedObject({
    bucket: UPLOAD_STAGING_BUCKET,
    storagePath: stagingKey("documents", file.storagePath),
    requiredPrefix: stagingKey("documents", `${documentFolder(party)}/`),
    claimedMimeType: mimeType,
  });
  if (!verified.ok) throw new FileRouteError(verified.code);
  const key = await publishStaged(
    "documents",
    file.storagePath,
    "document-commit",
  );
  if (!key) throw new FileRouteError("STORAGE_UNAVAILABLE");
  return { ...verified, fileName: key.slice(key.lastIndexOf("/") + 1), key };
}

/**
 * Ends a commit's objects once its outcome is known: an unwritten fresh copy
 * is deleted, and the staged object is kept only when a retry could still
 * publish it (an unexpected failure, not a refusal or a written row).
 */
export async function settleUpload(args: {
  storagePath: string;
  key: string | null;
  written: boolean;
  retryable: boolean;
}): Promise<void> {
  if (args.key && !args.written) await discardPublished("documents", args.key);
  if (!args.retryable) await discardStaged("documents", args.storagePath);
}

/** Locks the booking row so slot allocation and state checks serialize per booking. */
export async function lockAppointment(
  tx: Pick<PrismaLike, "$executeRaw">,
  appointmentId: string,
): Promise<void> {
  await tx.$executeRaw`SELECT 1 FROM "Appointment" WHERE id = ${appointmentId} FOR UPDATE`;
}

/** Resolves the caller on `tx` and refuses when the booking no longer accepts writes. */
export async function requireWritableParty(
  tx: Pick<PrismaLike, "appointment">,
  appointmentId: string,
  userId: string,
): Promise<DocumentParty> {
  const party = await resolveDocumentParty(tx, appointmentId, userId);
  if (!party) throw new FileRouteError("NOT_FOUND");
  const refusal = documentWriteRefusal(party.booking);
  if (refusal) {
    throw new FileRouteError(
      refusal,
      refusal === "UPLOAD_WINDOW_CLOSED"
        ? party.booking.uploadWindowClosesAt
        : null,
    );
  }
  return party;
}

/** The row for a verified object; `fileUrl` holds the canonical viewer path, never a signed link. */
export function documentRowData(args: {
  appointmentId: string;
  party: DocumentParty;
  stored: { fileName: string; fileSize: number; mimeType: string };
  storagePath: string;
  originalName: string;
  description: string | null;
  parentDocumentId: string | null;
  rootDocumentId: string | null;
  versionNo: number;
}) {
  const id = randomUUID();
  const byExpert = args.party.role === "expert";
  return {
    id,
    appointmentId: args.appointmentId,
    fileName: args.stored.fileName,
    originalName: args.originalName,
    fileSize: args.stored.fileSize,
    mimeType: args.stored.mimeType,
    fileUrl: getDocumentViewerUrl(id),
    storagePath: args.storagePath,
    description: args.description,
    uploadedByRole: byExpert ? ("CONSULTANT" as const) : ("CONSULTEE" as const),
    responseToDocumentId: args.parentDocumentId,
    rootDocumentId: args.rootDocumentId,
    versionNo: args.versionNo,
    ...(byExpert
      ? {
          reviewStatus: "APPROVED" as const,
          reviewedById: args.party.userId,
          reviewedAt: new Date(),
        }
      : { reviewStatus: "PENDING" as const }),
  };
}

/**
 * A live row already committed for this grant. A request replayed after a
 * lost response must return that row, never write a second one.
 */
export async function findCommittedUpload(
  tx: Pick<PrismaLike, "appointmentDocument">,
  appointmentId: string,
  storagePath: string,
): Promise<AppointmentDocument | null> {
  return tx.appointmentDocument.findFirst({
    where: {
      appointmentId,
      storagePath: ofGrant(storagePath),
      deletedAt: null,
    },
  });
}

/**
 * Writes a learner document or version, or an expert's shared file. Expert
 * replies go through the review route so status and reply land together.
 */
export async function commitDocumentUpload(args: {
  appointmentId: string;
  userId: string;
  input: DocumentCommitInput;
}): Promise<{
  document: AppointmentDocument;
  party: DocumentParty;
  replayed: boolean;
}> {
  const { appointmentId, userId, input } = args;
  const parentDocumentId = input.parentDocumentId ?? null;

  const preflight = await resolveDocumentParty(prisma, appointmentId, userId);
  if (!preflight) throw new FileRouteError("NOT_FOUND");
  if (preflight.role === "expert" && parentDocumentId) {
    throw new FileRouteError("INVALID_INPUT");
  }
  requirePartyGrant(preflight, input.storagePath);

  // A retry whose row already exists replays before any storage call.
  const committed = await findCommittedUpload(
    prisma,
    appointmentId,
    input.storagePath,
  );
  if (committed) {
    return { document: committed, party: preflight, replayed: true };
  }

  let key: string | null = null;
  try {
    const stored = await publishPartyUpload(preflight, input);
    key = stored.key;
    const outcome = await withVersionConflictRetry(() =>
      prisma.$transaction(async (tx) => {
        await lockAppointment(tx, appointmentId);
        const replayed = await findCommittedUpload(
          tx,
          appointmentId,
          input.storagePath,
        );
        if (replayed) {
          const party = await resolveDocumentParty(tx, appointmentId, userId);
          if (!party) throw new FileRouteError("NOT_FOUND");
          return { document: replayed, party, replayed: true };
        }
        const party = await requireWritableParty(tx, appointmentId, userId);
        const slot = await resolveDocumentThreadSlot(tx, {
          appointmentId,
          parentDocumentId,
          uploadedByRole: party.role === "expert" ? "CONSULTANT" : "CONSULTEE",
        });
        const document = await tx.appointmentDocument.create({
          data: documentRowData({
            appointmentId,
            party,
            stored,
            storagePath: stored.key,
            originalName: input.originalName,
            description: input.description?.trim() || null,
            parentDocumentId,
            rootDocumentId: slot.rootDocumentId,
            versionNo: slot.versionNo,
          }),
        });
        return { document, party, replayed: false };
      }),
    );
    await settleUpload({
      storagePath: input.storagePath,
      key,
      written: !outcome.replayed,
      retryable: false,
    });
    return outcome;
  } catch (error) {
    // A storage timeout or a failed write proves nothing about the staged
    // object; it stays so the client can retry without uploading again.
    const refused =
      error instanceof ThreadSlotError ||
      (error instanceof FileRouteError && error.code !== "STORAGE_UNAVAILABLE");
    await settleUpload({
      storagePath: input.storagePath,
      key,
      written: false,
      retryable: !refused,
    });
    if (error instanceof ThreadSlotError) {
      throw new FileRouteError(error.code);
    }
    if (error instanceof FileRouteError) throw error;
    Sentry.captureException(error, { tags: { subsystem: "documents" } });
    throw new FileRouteError("SERVER_ERROR");
  }
}
