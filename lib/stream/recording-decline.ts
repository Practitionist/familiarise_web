/**
 * Recordings of 1:1 sessions that must not exist anywhere: one a learner
 * DECLINED at or before the recording ended, or whose learner or expert has been erased.
 */

import {
  type Prisma,
  RecordingConsentDecision,
  RecordingStatus,
} from "@prisma/client";
import prisma from "@/lib/prisma";
import { oneToOneAppointmentOf } from "@/lib/compliance/erasure/one-to-one-bookings";
import { createRunFailureReporter } from "@/lib/observability/run-failures";
import { streamLogger } from "@/lib/stream-logger";
import {
  consentRegimeFor,
  meetingHostIds,
} from "@/lib/stream/recording-consent";
import type { AppointmentWithOwnership } from "@/lib/stream/recording-utils";
import { purgeExpiredRecordingAssets } from "@/lib/stream/recording-retention";

/** True for a 1:1 meeting whose learner declined at or before `endTime`; a host's no only muted that host. */
async function wasDeclinedDuringRecording(
  meetingId: string,
  appointment: AppointmentWithOwnership | null | undefined,
  endTime: Date,
): Promise<boolean> {
  if (consentRegimeFor(appointment) !== "ONE_TO_ONE") return false;
  if (!Number.isFinite(endTime.getTime())) return false;
  const declines = await prisma.recordingConsent.findMany({
    where: {
      meetingId,
      decision: RecordingConsentDecision.DECLINED,
      decidedAt: { lte: endTime },
    },
    select: { userId: true },
  });
  if (declines.length === 0) return false;
  const hosts = await meetingHostIds(meetingId);
  return declines.some((d) => !hosts.has(d.userId));
}

/** True for a 1:1 meeting whose learner or expert has been erased; Stream's ready event can arrive days after. */
async function hasErasedParty(
  meetingId: string,
  appointment: AppointmentWithOwnership | null | undefined,
): Promise<boolean> {
  if (consentRegimeFor(appointment) !== "ONE_TO_ONE") return false;
  const erased = await prisma.meeting.count({
    where: {
      id: meetingId,
      occurrence: {
        appointment: oneToOneAppointmentOf({ erasedAt: { not: null } }),
      },
    },
  });
  return erased > 0;
}

/** Why a ready recording must be discarded instead of kept; null to keep it. */
export async function recordingDiscardReason(
  meetingId: string,
  appointment: AppointmentWithOwnership | null | undefined,
  endTime: Date,
): Promise<"DECLINED" | "ERASED" | null> {
  if (await wasDeclinedDuringRecording(meetingId, appointment, endTime)) {
    return "DECLINED";
  }
  return (await hasErasedParty(meetingId, appointment)) ? "ERASED" : null;
}

const DECLINED_ROW_SELECT = {
  id: true,
  storagePath: true,
  thumbnailUrl: true,
  streamCallId: true,
  streamRecordingId: true,
} satisfies Prisma.RecordingSelect;

type DeclinedRow = Prisma.RecordingGetPayload<{
  select: typeof DECLINED_ROW_SELECT;
}>;

/** Puts the filename on one expired pre-ready row so expire-recordings can retry Stream's copy. */
async function stampDeclinedFilename(
  expired: DeclinedRow[],
  streamCallId: string,
  filename: string,
): Promise<DeclinedRow | null> {
  const unnamed = expired.find((row) => row.streamRecordingId === null);
  if (!unnamed) return null;
  try {
    const [stamped] = await prisma.recording.updateManyAndReturn({
      where: {
        id: unnamed.id,
        status: RecordingStatus.EXPIRED,
        streamRecordingId: null,
      },
      data: { streamRecordingId: filename, streamCallId },
      select: DECLINED_ROW_SELECT,
    });
    return stamped ?? null;
  } catch (error) {
    // Another row already holds this file; it carries the retry instead.
    const unique =
      typeof error === "object" &&
      error !== null &&
      "code" in error &&
      error.code === "P2002";
    if (unique) return null;
    throw error;
  }
}

/**
 * Expire any row for this file, delete its assets and Stream's copy. Safe to
 * retry: rows already EXPIRED are skipped and a recording Stream no longer has is a no-op.
 */
export async function discardRecording(args: {
  meetingId: string;
  streamCallId: string;
  filename: string;
  reason: "DECLINED" | "ERASED";
}): Promise<void> {
  // Expire before deleting: a copy finishing concurrently then misses its
  // TRANSFERRING CAS and deletes its own upload.
  const expired = await prisma.recording.updateManyAndReturn({
    where: {
      meetingId: args.meetingId,
      status: { not: RecordingStatus.EXPIRED },
      OR: [
        { streamRecordingId: args.filename },
        {
          streamRecordingId: null,
          status: {
            in: [RecordingStatus.PROCESSING, RecordingStatus.RECORDING],
          },
        },
      ],
    },
    data: {
      status: RecordingStatus.EXPIRED,
      recordingUrl: null,
      removedAt: new Date(),
      removalReason: args.reason === "DECLINED" ? "DECLINED" : null,
    },
    select: DECLINED_ROW_SELECT,
  });

  const carrier =
    expired.find((row) => row.streamRecordingId === args.filename) ??
    (await stampDeclinedFilename(expired, args.streamCallId, args.filename));
  const rows = expired.map((row) => (row.id === carrier?.id ? carrier : row));

  const failures = createRunFailureReporter("stream");
  for (const row of rows) {
    if (!row.storagePath && !row.thumbnailUrl && !row.streamRecordingId) {
      continue;
    }
    const purged = await purgeExpiredRecordingAssets(row, failures);
    if (!purged.success) {
      streamLogger.warn(
        "Discarded recording assets left for the expiry sweep",
        {
          recordingId: row.id,
          error: purged.error,
        },
      );
    }
  }
  failures.flush();

  if (!carrier) {
    // No row carries the filename, so nothing would retry a failed delete.
    const { deleteStreamRecordingCopy } =
      await import("@/lib/stream/recording-stream-delete");
    const deleted = await deleteStreamRecordingCopy({
      streamCallId: args.streamCallId,
      streamRecordingId: args.filename,
    });
    if (!deleted.success) {
      throw new Error(
        deleted.error ?? "Stream copy of a discarded recording not deleted",
      );
    }
  }
  streamLogger.info("Discarded recording", {
    reason: args.reason,
    streamCallId: args.streamCallId,
    filename: args.filename,
  });
}
