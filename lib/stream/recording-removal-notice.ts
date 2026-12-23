import "server-only";

import prisma, { type Tx } from "@/lib/prisma";
import {
  prepareDocumentAndRecordingEmail,
  stageDocumentAndRecordingEmail,
  type DocumentAndRecordingEmailArgs,
} from "@/lib/email/senders/booking";
import type { PreparedSpecEmails } from "@/lib/email/senders/shared";
import { notifyRecordingRemoved } from "@/lib/novu/service";
import type { StagedNotificationBundle } from "@/lib/novu/stage-then-attempt";
import {
  notificationScope,
  type RecordingRemovedPayload,
} from "@/lib/novu/workflows";
import { getAppUrl } from "@/lib/url";

interface RemovalNotice {
  recordingId: string;
  userIds: string[];
  bell: RecordingRemovedPayload;
  email: DocumentAndRecordingEmailArgs;
  pre: PreparedSpecEmails;
}

/** The notice to a booking's learners that one of its recordings was removed, and by whom; null when it has none. */
export async function prepareRecordingRemovedNotice(args: {
  recordingId: string;
  appointmentId: string;
  recordingTitle: string;
  /** The actor's name, or "Familiarise support" for a support removal. */
  removedBy: string;
}): Promise<RemovalNotice | null> {
  const appointment = await prisma.appointment.findUnique({
    relationLoadStrategy: "join",
    where: { id: args.appointmentId },
    select: {
      organizationId: true,
      consultation: { select: { requestedBy: { select: { userId: true } } } },
      mentorship: { select: { requestedBy: { select: { userId: true } } } },
      trial: { select: { learnerProfile: { select: { userId: true } } } },
      participants: {
        where: { role: "LEARNER", status: { in: ["CONFIRMED", "ATTENDED"] } },
        select: { userId: true },
      },
    },
  });
  if (!appointment) return null;
  const userIds = [
    ...new Set(
      [
        appointment.consultation?.requestedBy.userId,
        appointment.mentorship?.requestedBy.userId,
        appointment.trial?.learnerProfile.userId,
        ...appointment.participants.map((p) => p.userId),
      ].filter((id): id is string => Boolean(id)),
    ),
  ];
  if (userIds.length === 0) return null;
  const path = appointment.organizationId
    ? `/dashboard/organization/${appointment.organizationId}/appointments/${args.appointmentId}/recordings`
    : `/dashboard/go/auto/appointments/${args.appointmentId}/recordings`;
  const dashboardUrl = `${getAppUrl()}${path}`;
  const email: DocumentAndRecordingEmailArgs = {
    entityId: args.recordingId,
    userIds,
    kind: "RECORDING_REMOVED",
    actorName: args.removedBy,
    fileName: args.recordingTitle,
    dashboardUrl,
  };
  return {
    recordingId: args.recordingId,
    userIds,
    bell: {
      ...notificationScope(appointment.organizationId),
      recordingTitle: args.recordingTitle,
      consultantName: args.removedBy,
      dashboardUrl,
    },
    email,
    pre: await prepareDocumentAndRecordingEmail(email),
  };
}

/** Stages the notice in the transaction that removes the recording. */
export async function stageRecordingRemovedNotice(
  tx: Tx,
  { recordingId, userIds, bell, email, pre }: RemovalNotice,
): Promise<StagedNotificationBundle> {
  const bells = await notifyRecordingRemoved(
    userIds,
    bell,
    `recording.removed:${recordingId}`,
    { tx, entityRef: `recording:${recordingId}` },
  );
  return {
    bells: bells.map((result) => result.staged),
    emails: [
      {
        list: await stageDocumentAndRecordingEmail(tx, email, pre),
        emailType: email.kind,
      },
    ],
  };
}
