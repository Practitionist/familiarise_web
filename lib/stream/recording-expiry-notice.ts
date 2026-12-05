import "server-only";

import prisma from "@/lib/prisma";
import { stageDocumentAndRecordingEmailOnce } from "@/lib/email/senders/booking";
import { appointmentRecordingsHref } from "@/lib/novu/resolve-href";
import { notifyRecordingExpiring } from "@/lib/novu/service";
import { notificationScope } from "@/lib/novu/workflows";
import { liveParticipant } from "@/lib/booking/participants";
import { getEventAttendeeIds } from "@/lib/stream/recording-utils";

/** How long before its retention deadline a recording's watchers are told. */
export const RECORDING_EXPIRY_NOTICE_DAYS = 7;
const CLAIM_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const CLAIM_SCOPE = "stream.recording-expiring";

const lastDay = (deadline: Date) =>
  deadline.toLocaleDateString("en-IN", {
    day: "numeric",
    month: "short",
    year: "numeric",
    timeZone: "Asia/Kolkata",
  });

/** Of `candidates`, those the playback route would let play this recording now. */
async function canStillWatch(
  candidates: string[],
  target: { id: string; appointmentId: string; ordinal: number },
): Promise<string[]> {
  // Dynamic import: recording-slots reads the retention module, which loads this one.
  const { viewerPlaybackAccess } = await import("@/lib/stream/recording-slots");
  const watchers: string[] = [];
  for (const userId of candidates) {
    const access = await viewerPlaybackAccess(userId, {
      ...target,
      expired: false,
    });
    if (access.allowed) watchers.push(userId);
  }
  return watchers;
}

/**
 * Ring those of the recording-ready audience (`getEventAttendeeIds`) who may
 * still play the recording (`viewerPlaybackAccess`), and email only the host, the
 * live CONSULTANT rows among them. Both channels are claimed per recording and
 * deadline (`IdempotencyRecord`), so a later run, or the same run repeated, stages nothing new.
 */
export async function stageRecordingExpiringNotice(args: {
  recordingId: string;
  recordingTitle: string;
  deadline: Date;
  /** The recording's session: which run of the plan, and which session of it. */
  ordinal: number;
  appointment: Parameters<typeof getEventAttendeeIds>[0] & {
    id: string;
    organizationId: string | null;
  };
}): Promise<number> {
  const userIds = await canStillWatch(
    await getEventAttendeeIds(args.appointment),
    {
      id: args.recordingId,
      appointmentId: args.appointment.id,
      ordinal: args.ordinal,
    },
  );
  if (userIds.length === 0) return 0;
  const once = `${args.recordingId}:${args.deadline.toISOString().slice(0, 10)}`;
  const dashboardUrl = appointmentRecordingsHref(
    args.appointment.organizationId,
    args.appointment.id,
  );
  const expiresOn = lastDay(args.deadline);
  const { appointment } = args;
  const scope = appointment.webinar
    ? { appointment: { webinarId: appointment.webinar.id } }
    : appointment.class
      ? { appointment: { classId: appointment.class.id } }
      : { appointmentId: appointment.id };
  const hosts = await prisma.appointmentParticipant.findMany({
    where: {
      ...scope,
      ...liveParticipant(),
      userId: { in: userIds },
      role: "CONSULTANT",
    },
    select: { userId: true },
  });
  const hostIds = [...new Set(hosts.map((h) => h.userId))];
  // Emails first: each is claimed per recipient, so a run that stops before the bell repeats nothing.
  if (hostIds.length > 0) {
    await stageDocumentAndRecordingEmailOnce(
      {
        entityId: args.recordingId,
        userIds: hostIds,
        kind: "RECORDING_EXPIRING",
        fileName: args.recordingTitle,
        expiresOn,
        dashboardUrl,
      },
      {
        scope: CLAIM_SCOPE,
        key: (userId) => `recording-expiring:${once}:${userId}`,
        ttlMs: CLAIM_TTL_MS,
      },
    );
  }
  // The bell's own key names its recipients, so the recording and deadline are claimed with it.
  await prisma.$transaction(async (tx) => {
    const claimed = await tx.idempotencyRecord.createMany({
      data: [
        {
          scope: CLAIM_SCOPE,
          key: `bell:${once}`,
          userId: args.recordingId,
          requestHash: once,
          completedAt: new Date(),
          expiresAt: new Date(Date.now() + CLAIM_TTL_MS),
        },
      ],
      skipDuplicates: true,
    });
    if (claimed.count !== 1) return;
    await notifyRecordingExpiring(
      userIds,
      {
        ...notificationScope(args.appointment.organizationId),
        recordingTitle: args.recordingTitle,
        expiresOn,
        dashboardUrl,
      },
      `recording.expiring:${once}`,
      { tx, entityRef: `recording:${args.recordingId}` },
    );
  });
  return userIds.length;
}
