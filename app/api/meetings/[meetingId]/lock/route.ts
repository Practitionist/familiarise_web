import { NextRequest, NextResponse } from "next/server";

import {
  classRoomSeats,
  heardByRole,
  lockClassRoom,
  readRoomLock,
  unlockClassRoom,
} from "@/lib/meetings/class-voice";
import { announceRoomLock } from "@/lib/meetings/room-events";
import { guardMeetingRoute } from "@/lib/meetings/route-guard";
import { roomLockRequestSchema } from "@/lib/meetings/stage-qa";
import { reportSentryError } from "@/lib/observability/report";
import { meetingControlLimiter } from "@/lib/rate-limit";
import { streamLogger } from "@/lib/stream-logger";
import { toCallId } from "@/lib/stream/call-cid";

const notAClass = () =>
  NextResponse.json(
    { error: "Only a class room can be locked.", reason: "not_a_class" },
    { status: 400 },
  );

/** GET /api/meetings/[meetingId]/lock: whether the class room is locked, and whether the caller speaks only through a host. */
export async function GET(
  _req: NextRequest,
  { params }: { params: Promise<{ meetingId: string }> },
) {
  try {
    const guard = await guardMeetingRoute(params, "admit to");
    if (!guard.ok) return guard.response;
    const { access } = guard;
    const seats = classRoomSeats(access.appointment);
    if (seats === null) return notAClass();
    return NextResponse.json({
      locked: await readRoomLock(access.meetingId, seats),
      needsHost: access.collaboratorOf !== undefined,
    });
  } catch (error) {
    reportSentryError(error, { subsystem: "stream", op: "meetings.lock.get" });
    return NextResponse.json(
      { error: "Could not read whether the room is locked. Please try again." },
      { status: 500 },
    );
  }
}

/**
 * POST /api/meetings/[meetingId]/lock
 * Locks or unlocks a class room for a host or co-presenter. The lock is saved before Stream is asked to
 * silence anyone, so a Stream failure leaves a locked room and names whom to try again.
 */
export async function POST(
  req: NextRequest,
  { params }: { params: Promise<{ meetingId: string }> },
) {
  try {
    const guard = await guardMeetingRoute(
      params,
      "admit to",
      meetingControlLimiter,
    );
    if (!guard.ok) return guard.response;
    const { userId, access } = guard;
    const { meetingId } = access;

    if (access.role !== "host") {
      streamLogger.warn("Room lock refused — caller is not the host", {
        userId,
        meetingId,
        role: access.role,
      });
      return NextResponse.json(
        {
          error: "Only a host or co-presenter can lock the room.",
          reason: "not_host",
        },
        { status: 403 },
      );
    }
    const seats = classRoomSeats(access.appointment);
    if (seats === null) return notAClass();
    const parsed = roomLockRequestSchema.safeParse(
      await req.json().catch(() => null),
    );
    if (!parsed.success) {
      return NextResponse.json(
        { error: "locked must be true or false." },
        { status: 400 },
      );
    }

    const { locked } = parsed.data;
    const change = locked
      ? await lockClassRoom({
          meetingId,
          streamCallId: toCallId(access.streamCallId),
          seats,
          exempt: await heardByRole(access),
        })
      : await unlockClassRoom(meetingId, seats);
    if (change.changed) {
      // Read again, so of two hosts pressing at once the last event tells what was saved last.
      await announceRoomLock(
        toCallId(access.streamCallId),
        userId,
        await readRoomLock(meetingId, seats),
      );
    }
    streamLogger.info("Class room lock set by host", {
      userId,
      meetingId,
      locked,
      changed: change.changed,
      stillHeard: change.stillHeard.length,
    });
    return NextResponse.json({ locked, ...change });
  } catch (error) {
    reportSentryError(error, { subsystem: "stream", op: "meetings.lock" });
    return NextResponse.json(
      { error: "Could not change the lock. Please try again." },
      { status: 500 },
    );
  }
}
