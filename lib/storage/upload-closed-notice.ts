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
    | { outcome: "rejected"; reason: UploadRejectReason },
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
    outcome: closed.outcome,
    reason:
      closed.outcome === "rejected"
        ? uploadRejectCopy(closed.reason)
        : undefined,
    dashboardUrl: path,
    organizationId,
  });
}
