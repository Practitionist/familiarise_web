/**
 * A host's uploaded recording: the gates that decide whether a session may
 * take one (checked at open, re-read on `tx` under the appointment lock at
 * verify), and the verify that turns an assembled upload into an AVAILABLE
 * PLATFORM `Recording` the existing player, retention and erasure handle.
 */

import {
  MultipartUploadStatus,
  type OccurrenceOutcome,
  type Prisma,
  RecordingOrigin,
  RecordingStatus,
  RecordingStorageType,
  MeetingEndReason,
} from "@prisma/client";

import { governingBooking, withParentPlan } from "@/lib/booking/extra-sessions";
import { liveLearnerSeat } from "@/lib/booking/participants";
import { mayHostSession } from "@/lib/enterprise/membership-guards";
import type { FileErrorCode } from "@/lib/documents/file-errors";
import { lockAppointment } from "@/lib/documents/upload-pipeline";
import { resolveAppointmentOrgId } from "@/lib/meetings/call-provisioning";
import { findOrCreateOccurrenceMeetingTx } from "@/lib/meetings/occurrence-meeting";
import prisma, { type PrismaLike, type Tx } from "@/lib/prisma";
import { stageRecordingUploadClosedNotice } from "@/lib/storage/upload-closed-notice";
import { probeMp4 } from "@/lib/storage/mp4-probe";
import {
  insertRecordingUpload,
  isExpiredLiveUpload,
  reapExpiredUpload,
  reconcileExpiredOpenUpload,
  recordingUploadKey,
  rejectReasonOf,
  rejectUpload,
  releaseUploadStorage,
  settleAssembledUploadTx,
  uploadView,
  type UploadSession,
} from "@/lib/storage/multipart-upload";
import {
  abortR2MultipartUpload,
  createR2MultipartUpload,
  getR2ObjectRange,
  headR2Object,
} from "@/lib/storage/r2-client";
import { streamLogger } from "@/lib/stream-logger";
import { canonicalCallId } from "@/lib/stream/call-cid";
import {
  consentRefusal,
  consentRegimeFor,
} from "@/lib/stream/recording-consent";
import { stageAndSendRecordingReadyNotifications } from "@/lib/stream/recording-handlers";
import {
  planRetentionOrgSelect,
  retentionOccurrenceSelect,
  sessionRetentionDeadline,
} from "@/lib/stream/recording-retention";
import type {
  UploadRejectReason,
  UploadSessionView,
} from "@/lib/storage/multipart-contract";
import {
  UPLOAD_CONTENT_TYPE,
  type OpenUploadBody,
  type UploadSlot,
} from "@/lib/stream/recording-upload-contract";
import {
  generateRecordingTitle,
  getMeetingOwnershipInfo,
  hostProfileIds,
} from "@/lib/stream/recording-utils";
import { newId } from "@/lib/ids/new-id";

/** Uploaded recordings a session may hold; one the host removed (EXPIRED) frees its slot. */
const MAX_UPLOADED_RECORDINGS_PER_SESSION = 5;
/** The server probe's whole budget; the edge times a request out near 26 s. */
const PROBE_TIMEOUT_MS = 15_000;
/** A Meeting created for an upload has no Stream call: it is born ended and settled, so no sweep reads Stream for it. */
const UPLOAD_ROOM_END = MeetingEndReason.STREAM_NOT_FOUND;
/** Outcomes that mean nothing took place to record. */
const NOT_HELD_OUTCOMES: ReadonlySet<OccurrenceOutcome> = new Set([
  "HOST_ABSENT",
  "LEARNER_ABSENT",
  "NOBODY_JOINED",
]);
/** With no Meeting, only these decided outcomes leave nothing for a late room to change. */
const ROOMLESS_OUTCOMES: ReadonlySet<OccurrenceOutcome> = new Set([
  "OFFLINE",
  "HELD",
]);
const LIVE_UPLOAD: MultipartUploadStatus[] = [
  MultipartUploadStatus.OPEN,
  MultipartUploadStatus.ASSEMBLED,
];
const PLAYABLE: RecordingStatus[] = [
  RecordingStatus.READY,
  RecordingStatus.TRANSFERRING,
  RecordingStatus.AVAILABLE,
];

const planSelect = {
  expertProfileId: true,
  recordingEnabled: true,
  title: true,
  ...planRetentionOrgSelect,
  expertProfile: { select: { user: { select: { name: true } } } },
} satisfies Prisma.ConsultationPlanSelect;

const groupPlanSelect = {
  ...planSelect,
  collaborators: {
    where: {
      status: "ACCEPTED" as const,
      expertProfile: { deletedAt: null },
    },
    select: { expertProfileId: true, role: true },
  },
} satisfies Prisma.WebinarPlanSelect;

const retentionAppointment = retentionOccurrenceSelect.appointment.select;

/** Read on the class or mentorship itself, for its own sessions and for its extra ones. */
const soldSelect = {
  class: { select: { id: true, classPlan: { select: groupPlanSelect } } },
  mentorship: {
    select: {
      ...retentionAppointment.mentorship.select,
      mentorshipPlan: {
        select: {
          ...retentionAppointment.mentorship.select.mentorshipPlan.select,
          ...planSelect,
        },
      },
    },
  },
  participants: { where: liveLearnerSeat(), select: { userId: true } },
} satisfies Prisma.AppointmentSelect;

const uploadGateSelect = {
  ...retentionOccurrenceSelect,
  id: true,
  ordinal: true,
  appointmentId: true,
  startsAt: true,
  endsAt: true,
  isTentative: true,
  deletedAt: true,
  hostCancelledAt: true,
  completionStatus: true,
  outcome: true,
  expertProfileId: true,
  meeting: {
    select: {
      id: true,
      isRecording: true,
      endedAt: true,
      recordings: {
        where: { status: { in: PLAYABLE } },
        select: { id: true },
        take: 1,
      },
      _count: {
        select: {
          recordings: {
            where: {
              origin: RecordingOrigin.UPLOAD,
              status: { not: RecordingStatus.EXPIRED },
            },
          },
        },
      },
      recordingConsents: {
        select: { userId: true, decision: true, noticeVersion: true },
      },
      attendanceSettledAt: true,
      presences: { select: { userId: true } },
    },
  },
  multipartUploads: {
    where: { status: { in: LIVE_UPLOAD } },
    select: {
      id: true,
      purpose: true,
      uploadedById: true,
      status: true,
      expiresAt: true,
      updatedAt: true,
      storageKey: true,
      r2UploadId: true,
      sizeBytes: true,
      partSizeBytes: true,
    },
  },
  appointment: {
    select: {
      ...retentionAppointment,
      id: true,
      organizationId: true,
      deletedAt: true,
      organization: { select: { streamRecordingRetentionDays: true } },
      webinar: {
        select: { id: true, webinarPlan: { select: groupPlanSelect } },
      },
      ...soldSelect,
      extraOf: {
        select: {
          ...retentionAppointment.extraOf.select,
          id: true,
          ...soldSelect,
        },
      },
      consultation: { select: { consultationPlan: { select: planSelect } } },
      trial: {
        select: {
          id: true,
          expertProfileId: true,
          mentorshipPlan: { select: planSelect },
        },
      },
    },
  },
} satisfies Prisma.AppointmentOccurrenceSelect;

async function loadUploadGates(
  db: PrismaLike,
  where: { id: string } | { appointmentId: string },
) {
  const stored = await db.appointmentOccurrence.findMany({
    relationLoadStrategy: "join",
    where,
    select: uploadGateSelect,
    orderBy: [{ ordinal: "asc" }, { startsAt: "asc" }],
  });
  const rows = stored.map((row) => ({
    ...row,
    appointment: {
      ...withParentPlan(row.appointment),
      participants: governingBooking(row.appointment).participants,
    },
  }));
  const profileIds = rows.map((row) =>
    consentRegimeFor(row.appointment) === "ONE_TO_ONE"
      ? hostProfileIds(row.appointment, row.expertProfileId)
      : [],
  );
  const shared = profileIds.filter((ids) => ids.length > 1).flat();
  const profiles =
    shared.length > 0
      ? await db.expertProfile.findMany({
          where: { id: { in: shared } },
          select: { id: true, userId: true },
        })
      : [];
  // The hosts of a 1:1 that has more than one; empty for any other session.
  return rows.map((row, i) => ({
    ...row,
    hosts: profiles.filter((p) => profileIds[i].includes(p.id)),
  }));
}

type UploadGateRow = Awaited<ReturnType<typeof loadUploadGates>>[number];

export type UploadRefusal = Extract<
  FileErrorCode,
  | "FORBIDDEN"
  | "RECORDING_NOT_ENABLED"
  | "SESSION_NOT_HELD"
  | "SESSION_NOT_ENDED"
  | "RECORDING_CONSENT_MISSING"
  | "RECORDING_DECLINED"
  | "RECORDING_ATTESTATION_REQUIRED"
  | "SESSION_OUTCOME_PENDING"
  | "RECORDING_IN_PROGRESS"
  | "UPLOAD_IN_PROGRESS"
  | "RECORDING_UPLOAD_LIMIT"
  | "RECORDING_RETENTION_PASSED"
>;

interface UploadGateInput {
  expertProfileId: string | null;
  attested: boolean;
  now: Date;
  /** When a recording of this session would be deleted; null for not yet scheduled. */
  retentionDeadline: Date | null;
  /** The upload being verified, which does not count against itself. */
  selfUploadId: string | null;
}

/** The first gate the session fails, or null when the caller may upload to it. */
export function uploadGateRefusal(
  row: UploadGateRow,
  input: UploadGateInput,
): UploadRefusal | null {
  const { isOwner, recordingEnabled } = getMeetingOwnershipInfo(
    { occurrence: row },
    input.expertProfileId,
  );
  if (!isOwner) return "FORBIDDEN";
  if (!recordingEnabled) return "RECORDING_NOT_ENABLED";
  if (
    row.deletedAt ||
    row.isTentative ||
    row.hostCancelledAt ||
    row.appointment.deletedAt ||
    row.completionStatus === "CANCELLED" ||
    row.completionStatus === "RESCHEDULED" ||
    (row.outcome && NOT_HELD_OUTCOMES.has(row.outcome))
  ) {
    return "SESSION_NOT_HELD";
  }
  if (row.endsAt > input.now) return "SESSION_NOT_ENDED";
  if (consentRegimeFor(row.appointment) === "ONE_TO_ONE") {
    const answers = row.meeting?.recordingConsents ?? [];
    const parties = {
      learners: row.appointment.participants.map((p) => p.userId),
      hosts: new Set(row.hosts.map((h) => h.userId)),
    };
    // Uploading is the uploader's own yes; another host counts when they took part.
    const others = row.hosts.flatMap((h) =>
      h.id === input.expertProfileId ? [] : h.userId,
    );
    const tookPart = new Set(row.meeting?.presences.map((p) => p.userId));
    const refusal = consentRefusal("ONE_TO_ONE", answers, {
      ...parties,
      speakers: others.filter((id) => tookPart.has(id)),
    });
    if (refusal) return refusal.code;
    // Until Stream's record of the room is stored, nobody knows whether they did.
    if (
      row.meeting &&
      !row.meeting.attendanceSettledAt &&
      consentRefusal("ONE_TO_ONE", answers, { ...parties, speakers: others })
    ) {
      return "SESSION_OUTCOME_PENDING";
    }
  } else if (!input.attested) {
    return "RECORDING_ATTESTATION_REQUIRED";
  }
  // A room created now would change how the outcome sweep classifies an undecided session.
  if (!row.meeting && !(row.outcome && ROOMLESS_OUTCOMES.has(row.outcome))) {
    return "SESSION_OUTCOME_PENDING";
  }
  if (row.meeting?.isRecording) return "RECORDING_IN_PROGRESS";
  const others = row.multipartUploads.filter(
    (u) => u.id !== input.selfUploadId,
  );
  if (others.length > 0) return "UPLOAD_IN_PROGRESS";
  if (
    (row.meeting?._count.recordings ?? 0) >= MAX_UPLOADED_RECORDINGS_PER_SESSION
  ) {
    return "RECORDING_UPLOAD_LIMIT";
  }
  if (input.retentionDeadline && input.retentionDeadline <= input.now) {
    return "RECORDING_RETENTION_PASSED";
  }
  return null;
}

function retentionOf(
  db: PrismaLike,
  row: UploadGateRow,
  now: Date,
  chainEnds?: Map<string, Promise<Date>>,
) {
  return sessionRetentionDeadline(
    db,
    {
      startsAt: row.startsAt,
      meetingEndedAt: row.meeting?.endedAt ?? null,
      occurrence: row,
      orgRetentionDays:
        row.appointment.organization?.streamRecordingRetentionDays ?? null,
    },
    now,
    chainEnds,
  );
}

async function callerProfileId(userId: string): Promise<string | null> {
  const profile = await prisma.expertProfile.findUnique({
    where: { userId },
    select: { id: true },
  });
  return profile?.id ?? null;
}

/** The profile the gate judges: null once the group plan's organisation no longer lets this expert host. */
async function hostingProfileId(
  db: PrismaLike,
  row: UploadGateRow,
  profileId: string | null,
): Promise<string | null> {
  const { webinar, class: batch } = row.appointment;
  const groupPlan = webinar?.webinarPlan ?? batch?.classPlan;
  return profileId && (await mayHostSession(db, groupPlan, profileId))
    ? profileId
    : null;
}

/**
 * Reaps the expired sessions; false, reaping nothing more, when R2 completed an OPEN one
 * or could not say. A release R2 refused leaves the row ABORTED; the expire-recordings sweep retries it.
 */
async function reapExpiredUploads(
  sessions: UploadGateRow["multipartUploads"],
  now: Date,
): Promise<boolean> {
  for (const session of sessions) {
    if (session.status === MultipartUploadStatus.OPEN) {
      const check = await reconcileExpiredOpenUpload(session);
      if (check.kind === "inconclusive") {
        streamLogger.warn("Expired recording upload could not be read back", {
          uploadId: session.id,
          error: check.failure,
        });
      }
      if (check.kind === "inconclusive" || check.kind === "completed") {
        return false;
      }
    }
    const { failures } = await reapExpiredUpload(session, now);
    if (failures.length > 0) {
      streamLogger.warn("Expired recording upload's R2 storage not released", {
        uploadId: session.id,
        error: failures[0],
      });
    }
  }
  return true;
}

type OpenOutcome =
  | { kind: "opened"; session: UploadSessionView }
  | { kind: "not-found" }
  | { kind: "refused"; code: UploadRefusal; uploadId?: string }
  | { kind: "unavailable" };

/** Gates the session, creates the R2 upload and inserts the OPEN session with a pre-allocated recording id. */
export async function openRecordingUpload(
  body: OpenUploadBody,
  userId: string,
  now: Date,
): Promise<OpenOutcome> {
  const [row] = await loadUploadGates(prisma, { id: body.occurrenceId });
  if (!row) return { kind: "not-found" };
  const gateInput: UploadGateInput = {
    expertProfileId: await hostingProfileId(
      prisma,
      row,
      await callerProfileId(userId),
    ),
    attested: body.attested,
    now,
    retentionDeadline: await retentionOf(prisma, row, now),
    selfUploadId: null,
  };
  let refusal = uploadGateRefusal(row, gateInput);
  // An expired session holds the live slot but can go no further: reap it when nothing else blocks.
  if (
    refusal === "UPLOAD_IN_PROGRESS" &&
    row.multipartUploads.every((u) => isExpiredLiveUpload(u, now))
  ) {
    refusal = uploadGateRefusal({ ...row, multipartUploads: [] }, gateInput);
    if (!refusal && !(await reapExpiredUploads(row.multipartUploads, now))) {
      refusal = "UPLOAD_IN_PROGRESS";
    }
  }
  if (refusal === "UPLOAD_IN_PROGRESS") {
    const own = row.multipartUploads.find((u) => u.uploadedById === userId);
    return { kind: "refused", code: refusal, uploadId: own?.id };
  }
  if (refusal) return { kind: "refused", code: refusal };

  const sessionId = newId();
  const recordingId = newId();
  const storageKey = recordingUploadKey(recordingId, sessionId);
  let r2UploadId: string;
  try {
    r2UploadId = await createR2MultipartUpload({
      key: storageKey,
      contentType: UPLOAD_CONTENT_TYPE,
    });
  } catch (error) {
    streamLogger.warn("R2 refused to start a recording upload", {
      occurrenceId: row.id,
      error: error instanceof Error ? error.message : String(error),
    });
    return { kind: "unavailable" };
  }
  let session: Awaited<ReturnType<typeof insertRecordingUpload>>;
  try {
    session = await insertRecordingUpload({
      id: sessionId,
      occurrenceId: row.id,
      recordingId,
      uploadedById: userId,
      originalName: body.originalName,
      sizeBytes: body.sizeBytes,
      contentFingerprint: body.contentFingerprint,
      storageKey,
      r2UploadId,
      now,
    });
  } catch (error) {
    // No row names this R2 upload, so no sweep could find it.
    await abortR2MultipartUpload({ key: storageKey, uploadId: r2UploadId });
    throw error;
  }
  if (!session) {
    // Another open won the one live slot; R2's lifecycle rule is the backstop if this abort fails.
    await abortR2MultipartUpload({ key: storageKey, uploadId: r2UploadId });
    return { kind: "refused", code: "UPLOAD_IN_PROGRESS" };
  }
  return { kind: "opened", session: uploadView(session, []) };
}

type VerifyOutcome =
  | { kind: "done"; recordingId: string }
  | { kind: "rejected"; reason: UploadRejectReason }
  | { kind: "refused"; code: UploadRefusal | "NOT_FOUND" }
  | { kind: "incomplete" }
  | { kind: "closed" }
  | { kind: "unavailable" };

class UploadSettledElsewhere extends Error {}

/** Stages the ready bells and emails through the live-recording path; its claims make a repeat silent. */
async function announce(occurrenceId: string, recordingId: string) {
  try {
    const [row] = await loadUploadGates(prisma, { id: occurrenceId });
    await stageAndSendRecordingReadyNotifications(
      row?.appointment,
      recordingId,
    );
  } catch (error) {
    streamLogger.warn("Uploaded recording's ready notices not staged", {
      recordingId,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

async function rejected(
  session: UploadSession,
  reason: UploadRejectReason,
  notifyUploader: boolean,
): Promise<VerifyOutcome> {
  const stage = notifyUploader
    ? (tx: Tx) =>
        stageRecordingUploadClosedNotice(tx, session, {
          outcome: "rejected",
          reason,
        })
    : undefined;
  return (await rejectUpload(session, reason, stage))
    ? { kind: "rejected", reason }
    : { kind: "closed" };
}

/**
 * HEAD and probe the assembled object, then in one transaction: lock the
 * appointment, re-read the session and the gates at the clock read under the lock,
 * ensure the Meeting, create the Recording and CAS the session ASSEMBLED → DONE.
 * R2 is read before the transaction only.
 */
export async function verifyRecordingUpload(
  session: UploadSession,
  userId: string,
  /** Set by the sweep, which verifies after the uploader has left: a rejection or refusal tells them. */
  opts: { notifyUploader?: boolean } = {},
): Promise<VerifyOutcome> {
  const notifyUploader = opts.notifyUploader ?? false;
  const { occurrenceId, recordingId } = session;
  if (!occurrenceId || !recordingId) return { kind: "closed" };
  switch (session.status) {
    case MultipartUploadStatus.DONE:
      await announce(occurrenceId, recordingId);
      return { kind: "done", recordingId };
    case MultipartUploadStatus.REJECTED:
      return {
        kind: "rejected",
        reason: rejectReasonOf(session.rejectReason) ?? "TRUNCATED",
      };
    case MultipartUploadStatus.OPEN:
      return { kind: "incomplete" };
    case MultipartUploadStatus.ABORTED:
      return { kind: "closed" };
    case MultipartUploadStatus.ASSEMBLED:
      break;
  }

  let probe: Awaited<ReturnType<typeof probeMp4>>;
  // One deadline covers the HEAD and every range read of the probe.
  const deadline = new AbortController();
  const timer = setTimeout(
    () => deadline.abort(new Error("The upload probe timed out")),
    PROBE_TIMEOUT_MS,
  );
  const { signal } = deadline;
  try {
    const head = await headR2Object({ key: session.storageKey, signal });
    if (!head || head.contentLength !== session.sizeBytes) {
      return rejected(session, "SIZE_MISMATCH", notifyUploader);
    }
    probe = await probeMp4({
      size: session.sizeBytes,
      read: async (start, endInclusive) => {
        const bytes = await getR2ObjectRange({
          key: session.storageKey,
          start,
          endInclusive,
          ifMatch: head.etag,
          signal,
        });
        if (!bytes) throw new Error("The uploaded object disappeared");
        return bytes;
      },
    });
  } catch (error) {
    streamLogger.warn("Uploaded recording could not be read for its check", {
      uploadId: session.id,
      error: error instanceof Error ? error.message : String(error),
    });
    return { kind: "unavailable" };
  } finally {
    clearTimeout(timer);
  }
  if (!probe.ok) return rejected(session, probe.reason, notifyUploader);
  const video = probe;

  const [anchor] = await prisma.appointmentOccurrence.findMany({
    where: { id: occurrenceId },
    select: { appointmentId: true },
  });
  if (!anchor) return { kind: "refused", code: "NOT_FOUND" };
  const expertProfileId = await callerProfileId(userId);

  let outcome: VerifyOutcome;
  try {
    outcome = await prisma.$transaction(async (tx) => {
      // Settles ABORTED once; the sweep's verify tells the uploader in the same transaction.
      const refuse = async (
        code: UploadRefusal | "NOT_FOUND",
      ): Promise<VerifyOutcome> => {
        const aborted = await settleAssembledUploadTx(
          tx,
          session.id,
          "ABORTED",
        );
        if (aborted !== 1) throw new UploadSettledElsewhere();
        if (notifyUploader) {
          await stageRecordingUploadClosedNotice(tx, session, {
            outcome: "refused",
            code,
          });
        }
        return { kind: "refused", code };
      };
      await lockAppointment(tx, anchor.appointmentId);
      // A concurrent verify of this upload may have committed while this one waited.
      const current = await tx.multipartUpload.findUnique({
        where: { id: session.id },
        select: { status: true },
      });
      if (current?.status === MultipartUploadStatus.DONE) {
        return { kind: "done", recordingId };
      }
      const now = new Date();
      const [row] = await loadUploadGates(tx, { id: occurrenceId });
      const refusal: UploadRefusal | "NOT_FOUND" | null = row
        ? uploadGateRefusal(row, {
            expertProfileId: await hostingProfileId(tx, row, expertProfileId),
            // Open refused a group upload without the attestation, so the session carries it.
            attested: true,
            now,
            retentionDeadline: await retentionOf(tx, row, now),
            selfUploadId: session.id,
          })
        : "NOT_FOUND";
      if (!row || refusal) return refuse(refusal ?? "NOT_FOUND");
      const meeting =
        row.meeting ??
        (
          await findOrCreateOccurrenceMeetingTx(tx, {
            appointmentOccurrenceId: row.id,
            streamCallId: canonicalCallId(row.id),
            organizationId: resolveAppointmentOrgId(row.appointment),
            endedAt: row.endsAt,
            endedReason: UPLOAD_ROOM_END,
            attendanceSettledAt: now,
          })
        ).meeting;
      // A room saved by a visit that won the insert race may be recording by now.
      if (meeting.isRecording) return refuse("RECORDING_IN_PROGRESS");
      const meetingId = meeting.id;
      const group = consentRegimeFor(row.appointment) === "GROUP";
      await tx.recording.create({
        data: {
          id: recordingId,
          title: generateRecordingTitle(row.appointment, row.startsAt),
          recordingUrl: null,
          durationInMinutes: Math.max(
            0,
            Math.round(video.durationSeconds / 60),
          ),
          recordedAt: row.startsAt,
          status: RecordingStatus.AVAILABLE,
          storageType: RecordingStorageType.PLATFORM,
          origin: RecordingOrigin.UPLOAD,
          storagePath: session.storageKey,
          fileSize: session.sizeBytes,
          resolution:
            video.width > 0 && video.height > 0
              ? `${video.width}x${video.height}`
              : null,
          codec: "h264",
          uploadedById: userId,
          uploadAttestedAt: group ? session.createdAt : null,
          transferredAt: now,
          meetingId,
          organizationId: row.appointment.organizationId,
        },
      });
      const done = await settleAssembledUploadTx(tx, session.id, "DONE");
      // Erasure or a cancel aborted the session meanwhile: roll the Recording back.
      if (done !== 1) throw new UploadSettledElsewhere();
      return { kind: "done", recordingId };
    });
  } catch (error) {
    if (error instanceof UploadSettledElsewhere) return { kind: "closed" };
    throw error;
  }

  if (outcome.kind === "refused") {
    await releaseUploadStorage([session]);
  } else if (outcome.kind === "done") {
    await announce(occurrenceId, recordingId);
  }
  return outcome;
}

/** The host's per-session upload facts for a booking's ended sessions. */
export async function loadUploadSlots(
  appointmentId: string,
  userId: string,
  now: Date,
): Promise<UploadSlot[]> {
  const rows = await loadUploadGates(prisma, { appointmentId });
  // Every row is a session of this one booking, so of one plan.
  const expertProfileId = rows[0]
    ? await hostingProfileId(prisma, rows[0], await callerProfileId(userId))
    : null;
  const chainEnds = new Map<string, Promise<Date>>();
  const byOrdinal = new Map<number, UploadGateRow>();
  for (const row of rows) {
    if (row.endsAt > now || row.deletedAt) continue;
    const dead =
      row.completionStatus === "CANCELLED" ||
      row.completionStatus === "RESCHEDULED";
    if (!dead || !byOrdinal.has(row.ordinal)) byOrdinal.set(row.ordinal, row);
  }
  const slots: UploadSlot[] = [];
  for (const [ordinal, row] of byOrdinal) {
    const own = row.multipartUploads.find((u) => u.uploadedById === userId);
    const retentionDeadline = await retentionOf(prisma, row, now, chainEnds);
    slots.push({
      ordinal,
      occurrenceId: row.id,
      regime: consentRegimeFor(row.appointment),
      refusal: uploadGateRefusal(row, {
        expertProfileId,
        attested: true,
        now,
        retentionDeadline,
        selfUploadId: own?.id ?? null,
      }),
      hasRecording: (row.meeting?.recordings.length ?? 0) > 0,
      liveUploadId: own?.id ?? null,
      uploadedCount: row.meeting?._count.recordings ?? 0,
      uploadLimit: MAX_UPLOADED_RECORDINGS_PER_SESSION,
      addUntil: retentionDeadline?.toISOString() ?? null,
    });
  }
  return slots;
}
