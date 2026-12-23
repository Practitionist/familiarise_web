import { DocumentReviewStatus } from "@prisma/client";
import { NextResponse } from "next/server";
import { z } from "zod";

import prisma from "@/lib/prisma";
import { requireApiAuth } from "@/lib/auth-helpers";
import { applyRateLimit, documentReviewLimiter } from "@/lib/rate-limit";
import {
  FileRouteError,
  answerFileRoute,
  parseJsonBody,
} from "@/lib/documents/api-error";
import { resolveDocumentParty } from "@/lib/documents/document-party";
import {
  ThreadSlotError,
  isReviewTransitionAllowed,
  resolveDocumentThreadSlot,
  withVersionConflictRetry,
} from "@/lib/documents/document-review";
import {
  stageDocumentAdded,
  stageDocumentReviewOutcome,
} from "@/lib/documents/document-notify";
import {
  DOCUMENT_WRITE_REFUSALS,
  UploadedFileSchema,
  documentRowData,
  lockAppointment,
  lockDocumentParties,
  ofGrant,
  publishPartyUpload,
  requirePartyGrant,
  requireWritableParty,
} from "@/lib/documents/upload-pipeline";
import {
  flushNotificationsAfter,
  type StagedNotificationBundle,
} from "@/lib/novu/stage-then-attempt";
import { settlePublishedWrite } from "@/lib/storage/upload-staging";

type RouteContext = {
  params: Promise<{ appointmentId: string; documentId: string }>;
};

const ReviewSchema = z
  .object({
    reviewStatus: z.nativeEnum(DocumentReviewStatus).optional(),
    reviewNotes: z.string().trim().max(2000).nullish(),
    reply: UploadedFileSchema.optional(),
  })
  .refine(
    (b) =>
      b.reviewStatus !== undefined ||
      b.reviewNotes !== undefined ||
      b.reply !== undefined,
  );

const CLOSED: ReadonlySet<DocumentReviewStatus> = new Set([
  "APPROVED",
  "REJECTED",
]);

/**
 * The expert's review of the latest learner version: a status change, notes
 * and an optional reply file, written in one transaction. A newer learner
 * version makes the review stale (SUPERSEDED).
 */
export async function POST(request: Request, { params }: RouteContext) {
  return answerFileRoute(async () => {
    const auth = await requireApiAuth();
    if (auth.error) return auth.error;
    const userId = auth.session.user.id;
    const limited = await applyRateLimit(documentReviewLimiter, userId);
    if (limited) return limited;

    const { appointmentId, documentId } = await params;
    const body = await parseJsonBody(request, ReviewSchema);

    const preflight = await resolveDocumentParty(prisma, appointmentId, userId);
    if (!preflight) throw new FileRouteError("NOT_FOUND");
    if (preflight.role !== "expert") throw new FileRouteError("FORBIDDEN");
    if (body.reply) requirePartyGrant(preflight, body.reply.storagePath);
    // A committed reply replays before any storage call; the transaction
    // below owns the authoritative lookup.
    const committedReply = body.reply
      ? await prisma.appointmentDocument.findFirst({
          where: {
            appointmentId,
            storagePath: ofGrant(body.reply.storagePath),
            deletedAt: null,
            uploadedByRole: "EXPERT",
          },
          select: { id: true },
        })
      : null;

    let outcome;
    try {
      const stored =
        body.reply && !committedReply
          ? await publishPartyUpload(preflight, body.reply)
          : null;
      const write = () =>
        withVersionConflictRetry(() =>
          prisma.$transaction(async (tx) => {
            await lockDocumentParties(tx, preflight);
            await lockAppointment(tx, appointmentId);

            // A replay of a request whose response was lost returns the rows the
            // first attempt wrote, before the window and status checks can turn
            // a success into a refusal.
            const replayedReply = body.reply
              ? await tx.appointmentDocument.findFirst({
                  where: {
                    appointmentId,
                    storagePath: ofGrant(body.reply.storagePath),
                    deletedAt: null,
                    uploadedByRole: "EXPERT",
                  },
                  select: {
                    id: true,
                    originalName: true,
                    rootDocumentId: true,
                    versionNo: true,
                  },
                })
              : null;
            if (replayedReply) {
              const target = await tx.appointmentDocument.findFirst({
                where: { id: documentId, appointmentId, deletedAt: null },
                select: {
                  id: true,
                  originalName: true,
                  rootDocumentId: true,
                  versionNo: true,
                  reviewStatus: true,
                },
              });
              if (!target) throw new FileRouteError("NOT_FOUND");
              // The reply must belong to the target's thread; a replay against
              // an unrelated document is not a replay of this request.
              const replyRoot =
                replayedReply.rootDocumentId ?? replayedReply.id;
              const targetRoot = target.rootDocumentId ?? target.id;
              if (replyRoot !== targetRoot)
                throw new FileRouteError("NOT_FOUND");
              return {
                written: false,
                doc: target,
                nextStatus: target.reviewStatus,
                reply: replayedReply,
                notice: null,
              };
            }

            // A retried close without a reply file finds the status it set and
            // answers as the first write did.
            if (
              !body.reply &&
              body.reviewStatus &&
              CLOSED.has(body.reviewStatus)
            ) {
              const closed = await tx.appointmentDocument.findFirst({
                where: {
                  id: documentId,
                  appointmentId,
                  deletedAt: null,
                  uploadedByRole: "LEARNER",
                  reviewStatus: body.reviewStatus,
                },
                select: {
                  id: true,
                  originalName: true,
                  rootDocumentId: true,
                  versionNo: true,
                  reviewStatus: true,
                  reviewNotes: true,
                },
              });
              // A newer learner version supersedes the close; the main path answers SUPERSEDED.
              const superseded =
                closed !== null &&
                (await tx.appointmentDocument.count({
                  where: {
                    deletedAt: null,
                    uploadedByRole: "LEARNER",
                    versionNo: { gt: closed.versionNo },
                    OR: [
                      { id: closed.rootDocumentId ?? closed.id },
                      { rootDocumentId: closed.rootDocumentId ?? closed.id },
                    ],
                  },
                })) > 0;
              if (
                closed &&
                !superseded &&
                (body.reviewNotes === undefined ||
                  (body.reviewNotes || null) === closed.reviewNotes)
              ) {
                return {
                  written: false,
                  doc: closed,
                  nextStatus: closed.reviewStatus,
                  reply: null,
                  notice: null,
                };
              }
            }

            // The pre-read skipped verification because a row existed. If that
            // row vanished before the lock, refuse rather than write a reply
            // whose object was never checked.
            if (body.reply && !stored) {
              throw new FileRouteError("STORAGE_MISSING");
            }

            const party = await requireWritableParty(tx, appointmentId, userId);
            if (party.role !== "expert") throw new FileRouteError("FORBIDDEN");

            const doc = await tx.appointmentDocument.findFirst({
              where: {
                id: documentId,
                appointmentId,
                deletedAt: null,
                uploadedByRole: "LEARNER",
              },
              select: {
                id: true,
                originalName: true,
                rootDocumentId: true,
                versionNo: true,
                reviewStatus: true,
                isStorageMissing: true,
              },
            });
            if (!doc) throw new FileRouteError("NOT_FOUND");
            if (doc.isStorageMissing)
              throw new FileRouteError("STORAGE_MISSING");
            const rootId = doc.rootDocumentId ?? doc.id;
            const newerLearnerVersion = {
              deletedAt: null,
              uploadedByRole: "LEARNER" as const,
              versionNo: { gt: doc.versionNo },
            };
            const newer = await tx.appointmentDocument.count({
              where: {
                ...newerLearnerVersion,
                OR: [{ id: rootId }, { rootDocumentId: rootId }],
              },
            });
            if (newer > 0) throw new FileRouteError("SUPERSEDED");

            const nextStatus = body.reviewStatus ?? doc.reviewStatus;
            const statusChanged = nextStatus !== doc.reviewStatus;
            if (
              statusChanged &&
              !isReviewTransitionAllowed(doc.reviewStatus, nextStatus)
            ) {
              throw new FileRouteError("INVALID_REVIEW_TRANSITION");
            }
            if (!statusChanged && CLOSED.has(doc.reviewStatus)) {
              throw new FileRouteError("THREAD_CLOSED");
            }

            const reviewed = await tx.appointmentDocument.updateMany({
              where: {
                id: doc.id,
                deletedAt: null,
                uploadedByRole: "LEARNER",
                reviewStatus: doc.reviewStatus,
                ...(doc.rootDocumentId
                  ? {
                      rootDocument: {
                        is: { threadVersions: { none: newerLearnerVersion } },
                      },
                    }
                  : { threadVersions: { none: newerLearnerVersion } }),
              },
              data: {
                ...(statusChanged && {
                  reviewStatus: nextStatus,
                  reviewedAt: new Date(),
                  reviewedById: userId,
                }),
                ...(body.reviewNotes !== undefined && {
                  reviewNotes: body.reviewNotes || null,
                }),
              },
            });
            if (reviewed.count === 0) throw new FileRouteError("SUPERSEDED");

            let reply = null;
            if (body.reply && stored) {
              const slot = await resolveDocumentThreadSlot(tx, {
                appointmentId,
                parentDocumentId: doc.id,
                uploadedByRole: "EXPERT",
              });
              reply = await tx.appointmentDocument.create({
                data: documentRowData({
                  appointmentId,
                  party,
                  stored,
                  storagePath: stored.copy.key,
                  originalName: body.reply.originalName,
                  description: null,
                  parentDocumentId: doc.id,
                  rootDocumentId: slot.rootDocumentId,
                  versionNo: slot.versionNo,
                }),
                select: {
                  id: true,
                  originalName: true,
                  versionNo: true,
                  rootDocumentId: true,
                },
              });
            }
            let notice: StagedNotificationBundle | null = null;
            if (statusChanged) {
              notice = await stageDocumentReviewOutcome(
                tx,
                party,
                doc,
                nextStatus,
                body.reviewNotes ?? null,
              );
            } else if (reply) {
              notice = await stageDocumentAdded(tx, party, reply);
            }
            return { written: true, doc, nextStatus, reply, notice };
          }),
        );
      // A replay answered without a publish leaves storage untouched.
      outcome = stored
        ? await settlePublishedWrite(
            stored.copy,
            DOCUMENT_WRITE_REFUSALS,
            write,
            (o) => (o.written && o.reply ? "written" : "replayed"),
          )
        : await write();
    } catch (error) {
      if (error instanceof ThreadSlotError) {
        throw new FileRouteError(error.code);
      }
      throw error;
    }

    const { doc, nextStatus, reply, notice } = outcome;
    if (notice) await flushNotificationsAfter(notice, "document-review notice");

    return NextResponse.json(
      {
        document: { id: doc.id, reviewStatus: nextStatus },
        reply: reply ? { id: reply.id, versionNo: reply.versionNo } : null,
      },
      { headers: { "Cache-Control": "private, no-store" } },
    );
  });
}
