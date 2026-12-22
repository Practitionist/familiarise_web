import {
  notifyDocumentReviewed,
  notifyDocumentUploaded,
} from "@/lib/novu/service";
import type { StagedNotificationBundle } from "@/lib/novu/stage-then-attempt";
import type { Tx } from "@/lib/prisma";
import type { TriggerResult } from "@/lib/novu/outbox";
import {
  stageDocumentAndRecordingEmail,
  type DocumentAndRecordingEmailArgs,
} from "@/lib/email/senders/booking";
import { notificationScope } from "@/lib/novu/workflows";
import type { ReviewStatus } from "./document-review";
import type { DocumentParty } from "./document-party";
import { documentsWorkspacePath } from "./urls";
import { getAppUrl } from "@/lib/url";

function workspaceUrl(
  party: DocumentParty,
  recipient: "learner" | "expert",
  threadRootId: string,
): string {
  const booking = party.booking;
  const person = recipient === "learner" ? booking.learner : booking.expert;
  return `${getAppUrl()}${documentsWorkspacePath({
    appointmentId: booking.id,
    organizationId: booking.organizationId,
    personal: {
      kind: recipient === "learner" ? "consultee" : "consultant",
      profileId: person.profileId,
    },
    threadRootId,
  })}`;
}

/** Stages the email beside its bell; an email that fails to render stages nothing and never throws. */
async function withEmail(
  tx: Tx,
  bell: TriggerResult,
  email: DocumentAndRecordingEmailArgs,
): Promise<StagedNotificationBundle> {
  return {
    bells: [bell.staged],
    emails: [
      {
        list: await stageDocumentAndRecordingEmail(tx, email),
        emailType: email.kind,
      },
    ],
  };
}

/** Tells the other side of the booking that a file was added, in the transaction that adds it. */
export async function stageDocumentAdded(
  tx: Tx,
  party: DocumentParty,
  document: {
    id: string;
    originalName: string;
    versionNo: number;
    rootDocumentId: string | null;
  },
): Promise<StagedNotificationBundle> {
  const recipient = party.role === "learner" ? "expert" : "learner";
  const booking = party.booking;
  const recipientUserId =
    recipient === "expert" ? booking.expert.userId : booking.learner.userId;
  const dashboardUrl = workspaceUrl(
    party,
    recipient,
    document.rootDocumentId ?? document.id,
  );
  const bell = await notifyDocumentUploaded(
    recipientUserId,
    {
      ...notificationScope(booking.organizationId),
      appointmentId: booking.id,
      documentId: document.id,
      uploadedByRole: party.role === "learner" ? "LEARNER" : "EXPERT",
      fileName: document.originalName,
      isThreaded: document.rootDocumentId !== null,
      versionNo: document.versionNo,
      consultantName: booking.expert.name,
      consulteeName: booking.learner.name,
      dashboardUrl,
    },
    { tx },
  );
  return withEmail(tx, bell, {
    entityId: document.id,
    userIds: [recipientUserId],
    kind: "DOCUMENT_UPLOADED",
    actorName:
      party.role === "learner" ? booking.learner.name : booking.expert.name,
    fileName: document.originalName,
    versionNo: document.versionNo,
    dashboardUrl,
  });
}

/** Tells the learner their version was reviewed, in the transaction that reviews it. */
export async function stageDocumentReviewOutcome(
  tx: Tx,
  party: DocumentParty,
  document: {
    id: string;
    originalName: string;
    rootDocumentId: string | null;
  },
  reviewStatus: ReviewStatus,
  reviewNotes: string | null,
): Promise<StagedNotificationBundle> {
  const booking = party.booking;
  const dashboardUrl = workspaceUrl(
    party,
    "learner",
    document.rootDocumentId ?? document.id,
  );
  const bell = await notifyDocumentReviewed(
    booking.learner.userId,
    {
      ...notificationScope(booking.organizationId),
      appointmentId: booking.id,
      documentId: document.id,
      reviewStatus,
      reviewNotes: reviewNotes ?? undefined,
      originalName: document.originalName,
      consultantName: booking.expert.name,
      dashboardUrl,
    },
    { tx },
  );
  return withEmail(tx, bell, {
    entityId: document.id,
    userIds: [booking.learner.userId],
    kind: "DOCUMENT_REVIEWED",
    actorName: booking.expert.name,
    fileName: document.originalName,
    reviewStatus,
    reviewNotes,
    dashboardUrl,
  });
}
