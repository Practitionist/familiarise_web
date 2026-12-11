import "server-only";

import type { Tx } from "@/lib/prisma";
import { stageDocumentAndRecordingEmail } from "@/lib/email/senders/booking";
import {
  formatNotificationDateTime,
  resolveRecipientTimezones,
} from "@/lib/novu/humanize";
import { stageBell } from "@/lib/novu/stage-bell";
import { NOVU_WORKFLOWS, notificationScope } from "@/lib/novu/workflows";
import { goHref } from "@/lib/dashboard/go";
import {
  uploadRejectCopy,
  type UploadRejectReason,
} from "@/lib/storage/multipart-contract";
import type { UploadRefusal } from "@/lib/stream/recording-upload";

/** An upload a sweep closed after the uploader left: it ran out of time, or its file was refused. */
export interface ClosedUpload {
  uploaderId: string;
  /** The upload session or product file id; one notice per id. */
  entityId: string;
  fileName: string;
  target: string;
  outcome: "expired" | "rejected";
  reason?: string;
  dashboardUrl: string;
  organizationId: string | null;
}

/**
 * Stage one bell and one email to the uploader on the transaction that closed
 * the upload; the relays send them.
 */
export async function stageUploadClosedNotice(
  tx: Tx,
  upload: ClosedUpload,
): Promise<void> {
  await stageBell(tx, {
    workflowId: NOVU_WORKFLOWS.UPLOAD_CLOSED,
    recipients: [upload.uploaderId],
    payload: {
      ...notificationScope(upload.organizationId),
      fileName: upload.fileName,
      target: upload.target,
      outcome: upload.outcome,
      reason: upload.reason,
      dashboardUrl: upload.dashboardUrl,
    },
    dedupeKey: `upload-closed:${upload.entityId}`,
    entityRef: `upload:${upload.entityId}`,
  });
  await stageDocumentAndRecordingEmail(tx, {
    entityId: `upload:${upload.entityId}`,
    userIds: [upload.uploaderId],
    kind: upload.outcome === "expired" ? "UPLOAD_EXPIRED" : "UPLOAD_REJECTED",
    fileName: upload.fileName,
    target: upload.target,
    reason: upload.reason,
    dashboardUrl: upload.dashboardUrl,
  });
}

/** Why a checked recording upload was refused after the uploader left, said after the fact. */
const REFUSAL_REASONS: Record<UploadRefusal | "NOT_FOUND", string> = {
  FORBIDDEN:
    "You no longer host this session, so you can't add a recording to it.",
  RECORDING_NOT_ENABLED: "Recording is no longer turned on for this plan.",
  SESSION_NOT_HELD:
    "This session was cancelled or marked as not held, so it can't have a recording.",
  SESSION_NOT_ENDED:
    "This session hasn't ended yet. Upload the file again once it has.",
  RECORDING_CONSENT_MISSING:
    "Not every learner agreed to recording in the session lobby, so a recording can't be added.",
  RECORDING_DECLINED:
    "A participant asked not to be recorded, so a recording can't be added.",
  RECORDING_ATTESTATION_REQUIRED:
    "A group recording can be added only if everyone on it was told. Upload it again and tick the box.",
  SESSION_OUTCOME_PENDING:
    "We were still confirming that this session took place. Upload the file again in a few hours.",
  RECORDING_IN_PROGRESS:
    "This session was being recorded at the time. Upload the file again once that recording has ended.",
  UPLOAD_IN_PROGRESS:
    "Another recording upload for this session was already running.",
  RECORDING_UPLOAD_LIMIT:
    "This session already has the most uploaded recordings it can hold. Remove one, then upload the file again.",
  RECORDING_RETENTION_PASSED:
    "Recordings of this session are no longer kept, so a new one can't be added.",
  NOT_FOUND: "This session no longer exists.",
};

/** The notice for a recording upload session, read on `tx` from its session's booking. */
export async function stageRecordingUploadClosedNotice(
  tx: Tx,
  session: {
    id: string;
    originalName: string;
    uploadedById: string | null;
    occurrenceId: string | null;
  },
  closed:
    | { outcome: "expired" }
    | { outcome: "rejected"; reason: UploadRejectReason }
    | { outcome: "refused"; code: UploadRefusal | "NOT_FOUND" },
): Promise<void> {
  if (!session.uploadedById || !session.occurrenceId) return;
  const occurrence = await tx.appointmentOccurrence.findUnique({
    where: { id: session.occurrenceId },
    select: {
      startsAt: true,
      appointmentId: true,
      appointment: { select: { organizationId: true } },
    },
  });
  if (!occurrence) return;
  const zones = await resolveRecipientTimezones([session.uploadedById], tx);
  const when = formatNotificationDateTime(
    occurrence.startsAt,
    zones.get(session.uploadedById),
  );
  const organizationId = occurrence.appointment.organizationId;
  const path = organizationId
    ? `/dashboard/organization/${organizationId}/appointments/${occurrence.appointmentId}/recordings`
    : goHref("auto", `appointments/${occurrence.appointmentId}/recordings`);
  await stageUploadClosedNotice(tx, {
    uploaderId: session.uploadedById,
    entityId: session.id,
    fileName: session.originalName,
    target: when ? `your session on ${when}` : "your session",
    outcome: closed.outcome === "expired" ? "expired" : "rejected",
    reason:
      closed.outcome === "rejected"
        ? uploadRejectCopy(closed.reason)
        : closed.outcome === "refused"
          ? REFUSAL_REASONS[closed.code]
          : undefined,
    dashboardUrl: path,
    organizationId,
  });
}
