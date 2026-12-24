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

/**
 * True for a 1:1 meeting whose learner declined at or before `endTime`, whatever they answered since;
 * a host's no only muted that host.
 */
async function wasDeclinedDuringRecording(
  meetingId: string,
  appointment: AppointmentWithOwnership | null | undefined,
  endTime: Date,
): Promise<boolean> {
  if (consentRegimeFor(appointment) !== "ONE_TO_ONE") return false;
  if (!Number.isFinite(endTime.getTime())) return false;
  const decided = await prisma.meeting.count({
    where: { id: meetingId, recordingDiscardDecidedAt: { lte: endTime } },
  });
  if (decided > 0) return true;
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
      streamRecordingId: args.filename,
    },
    data: {
      status: RecordingStatus.EXPIRED,
      recordingUrl: null,
      removedAt: new Date(),
      removalReason: args.reason === "DECLINED" ? "DECLINED" : null,
    },
    select: DECLINED_ROW_SELECT,
  });

  const failures = createRunFailureReporter("stream");
  for (const row of expired) {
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

  if (expired.length === 0) {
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
