import * as Sentry from "@sentry/nextjs";
import type { AppointmentDocument } from "@prisma/client";
import { z } from "zod";

import prisma, { type PrismaLike } from "@/lib/prisma";
import {
  discardStaged,
  grantKeyPrefix,
  isGrantKey,
  settlePublishedWrite,
  withStagedClaim,
  type PublishedCopy,
} from "@/lib/storage/upload-staging";
import { FileRouteError } from "./api-error";
import {
  documentWithdrawalRefusal,
  documentWriteRefusal,
  resolveDocumentParty,
  type DocumentParty,
  type DocumentWriteRefusal,
} from "./document-party";
import {
  ThreadSlotError,
  resolveDocumentThreadSlot,
  withVersionConflictRetry,
} from "./document-review";
import { MAX_FILE_BYTES, validateUploadFile } from "./file-policy";
import { newId } from "@/lib/ids/new-id";
import type { StagedNotificationBundle } from "@/lib/novu/stage-then-attempt";
import { stageDocumentAdded } from "./document-notify";

/**
 * Presign-then-commit for session documents. The browser PUTs bytes to
 * staging; the commit checks a private claim copy, copies the claim to a fresh key in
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

/** The errors a document write throws on purpose inside its transaction: each one rolled it back. */
export const DOCUMENT_WRITE_REFUSALS = [FileRouteError, ThreadSlotError];

/**
 * Checks a claim copy of this party's staged grant against its declared type
 * (a refused one is deleted from staging), then copies the claim to a fresh
 * key the caller writes through `settlePublishedWrite`.
 */
export async function publishPartyUpload(
  party: DocumentParty,
  file: UploadedFile,
): Promise<{
  fileName: string;
  fileSize: number;
  mimeType: string;
  copy: PublishedCopy;
}> {
  let mimeType: string;
  try {
    mimeType = checkDeclaredFile(file);
  } catch (error) {
    await discardStaged("documents", file.storagePath);
    throw error;
  }
  requirePartyGrant(party, file.storagePath);
  return withStagedClaim(
    "documents",
    file.storagePath,
    "document-commit",
    async (claim) => {
      const verified = await claim.verify(mimeType);
      if (!verified.ok) throw new FileRouteError(verified.code);
      const copy = await claim.publish();
      if (!copy) throw new FileRouteError("STORAGE_UNAVAILABLE");
      return {
        fileSize: verified.fileSize,
        mimeType: verified.mimeType,
        fileName: copy.key.slice(copy.key.lastIndexOf("/") + 1),
        copy,
      };
    },
  );
}

/** Locks the booking row so slot allocation and state checks serialize per booking. */
export async function lockAppointment(
  tx: Pick<PrismaLike, "$executeRaw">,
  appointmentId: string,
): Promise<void> {
  await tx.$executeRaw`SELECT 1 FROM "Appointment" WHERE id = ${appointmentId} FOR UPDATE`;
}

/**
 * Locks both parties' account rows, before any other row a write locks. An erasure
 * stamps the account first, so it either waits for this write or `requireWritableParty` reads it.
 */
export async function lockDocumentParties(
  tx: Pick<PrismaLike, "$executeRaw">,
  { booking }: DocumentParty,
): Promise<void> {
  await tx.$executeRaw`SELECT 1 FROM "User" WHERE id IN (${booking.learner.userId}, ${booking.expert.userId}) ORDER BY id FOR SHARE`;
}

/** Resolves the caller on `tx` and refuses when the booking no longer accepts writes. */
export function requireWritableParty(
  tx: Pick<PrismaLike, "appointment">,
  appointmentId: string,
  userId: string,
): Promise<DocumentParty> {
  return requireParty(tx, appointmentId, userId, (party) =>
    documentWriteRefusal(party.booking),
  );
}

/** As `requireWritableParty`, except that a learner's withdrawal outlives the expert's erasure. */
export function requireRemovingParty(
  tx: Pick<PrismaLike, "appointment">,
  appointmentId: string,
  userId: string,
): Promise<DocumentParty> {
  return requireParty(tx, appointmentId, userId, (party) =>
    party.role === "learner"
      ? documentWithdrawalRefusal(party.booking)
      : documentWriteRefusal(party.booking),
  );
}

async function requireParty(
  tx: Pick<PrismaLike, "appointment">,
  appointmentId: string,
  userId: string,
  refusalOf: (party: DocumentParty) => DocumentWriteRefusal | null,
): Promise<DocumentParty> {
  const party = await resolveDocumentParty(tx, appointmentId, userId);
  if (!party) throw new FileRouteError("NOT_FOUND");
  const refusal = refusalOf(party);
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

/** The row for a verified object; the viewer path is derived from its id at read time. */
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
  const id = newId();
  const byExpert = args.party.role === "expert";
  return {
    id,
    appointmentId: args.appointmentId,
    fileName: args.stored.fileName,
    originalName: args.originalName,
    fileSize: args.stored.fileSize,
    mimeType: args.stored.mimeType,
    storagePath: args.storagePath,
    description: args.description,
    uploadedByRole: byExpert ? ("EXPERT" as const) : ("LEARNER" as const),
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
  replayed: boolean;
  /** The other side's notice, staged with the row; null on a replay, which is the same document. */
  notice: StagedNotificationBundle | null;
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
    return { document: committed, replayed: true, notice: null };
  }

  try {
    const stored = await publishPartyUpload(preflight, input);
    return await settlePublishedWrite(
      stored.copy,
      DOCUMENT_WRITE_REFUSALS,
      () =>
        withVersionConflictRetry(() =>
          prisma.$transaction(async (tx) => {
            await lockDocumentParties(tx, preflight);
            await lockAppointment(tx, appointmentId);
            const replayed = await findCommittedUpload(
              tx,
              appointmentId,
              input.storagePath,
            );
            if (replayed) {
              const party = await resolveDocumentParty(
                tx,
                appointmentId,
                userId,
              );
              if (!party) throw new FileRouteError("NOT_FOUND");
              return { document: replayed, replayed: true, notice: null };
            }
            const party = await requireWritableParty(tx, appointmentId, userId);
            const slot = await resolveDocumentThreadSlot(tx, {
              appointmentId,
              parentDocumentId,
              uploadedByRole: party.role === "expert" ? "EXPERT" : "LEARNER",
            });
            const document = await tx.appointmentDocument.create({
              data: documentRowData({
                appointmentId,
                party,
                stored,
                storagePath: stored.copy.key,
                originalName: input.originalName,
                description: input.description?.trim() || null,
                parentDocumentId,
                rootDocumentId: slot.rootDocumentId,
                versionNo: slot.versionNo,
              }),
            });
            return {
              document,
              replayed: false,
              notice: await stageDocumentAdded(tx, party, document),
            };
          }),
        ),
      (outcome) => (outcome.replayed ? "replayed" : "written"),
    );
  } catch (error) {
    if (error instanceof ThreadSlotError) {
      throw new FileRouteError(error.code);
    }
    if (error instanceof FileRouteError) throw error;
    Sentry.captureException(error, { tags: { subsystem: "documents" } });
    throw new FileRouteError("SERVER_ERROR");
  }
}
