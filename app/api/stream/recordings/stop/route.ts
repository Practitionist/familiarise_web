/**
 * Stop Recording API Route
 * POST /api/stream/recordings/stop
 *
 * Stops recording for a video call. Only experts can stop recordings.
 */

import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { stopRecordingNow } from "@/lib/stream/recording-stop";
import { getMeetingOwnershipInfo } from "@/lib/stream/recording-utils";
import { withParentPlan } from "@/lib/booking/extra-sessions";
import { RECORDING_PLANS_INCLUDE } from "@/lib/stream/recording-plans";
import prisma from "@/lib/prisma";
import {
  answerFileRoute,
  fileApiError,
  parseJsonBody,
} from "@/lib/documents/api-error";

import { getSession } from "@/lib/auth-server";
import { mayHostSession } from "@/lib/enterprise/membership-guards";

const stopRecordingSchema = z.object({
  meetingId: z.string().min(1, "Meeting session ID is required"),
});

export async function POST(req: NextRequest) {
  return answerFileRoute(async () => {
    const session = await getSession();
    if (!session?.user) return fileApiError("UNAUTHORIZED");

    // Capability, not PlatformRole (#org-appts): anyone who OWNS an expertProfile
    // (incl. an org EXPERT whose marketplace identity is LEARNER) may control
    // their own recordings — the per-appointment ownership check below is the
    // real authz. ADMIN/STAFF are handled by that check too.
    if (!session.user.expertProfileId) return fileApiError("FORBIDDEN");

    const { meetingId } = await parseJsonBody(req, stopRecordingSchema);

    // Verify the meeting session exists
    const stored = await prisma.meeting.findUnique({
      relationLoadStrategy: "join",
      where: { id: meetingId },
      include: {
        occurrence: {
          include: { appointment: { include: RECORDING_PLANS_INCLUDE } },
        },
      },
    });

    if (!stored) return fileApiError("NOT_FOUND");
    const meeting = {
      ...stored,
      occurrence: {
        ...stored.occurrence,
        appointment: withParentPlan(stored.occurrence.appointment),
      },
    };

    // Look up expert profile for the logged-in user
    const expertProfile = await prisma.expertProfile.findUnique({
      where: { userId: session.user.id },
      select: { id: true },
    });

    const normalizedMeeting =
      meeting.occurrence?.appointment?.trial &&
      !meeting.occurrence.appointment.mentorship
        ? {
            ...meeting,
            occurrence: {
              ...meeting.occurrence,
              appointment: {
                ...meeting.occurrence.appointment,
                mentorship: meeting.occurrence.appointment.trial,
              },
            },
          }
        : meeting;

    // Verify the expert owns this appointment using helper function
    const { isOwner } = getMeetingOwnershipInfo(
      normalizedMeeting,
      expertProfile?.id,
    );

    if (!isOwner || !expertProfile) return fileApiError("FORBIDDEN");
    const { webinar, class: batch } = meeting.occurrence.appointment;
    const groupPlan = webinar?.webinarPlan ?? batch?.classPlan;
    if (!(await mayHostSession(prisma, groupPlan, expertProfile.id))) {
      return fileApiError("FORBIDDEN");
    }
    if (!meeting.isRecording) return fileApiError("RECORDING_NOT_IN_PROGRESS");

    // The room counts as recording, with every consent restriction, until Stream confirms the stop.
    if (!(await stopRecordingNow(meetingId))) {
      return fileApiError("VENDOR_UNAVAILABLE");
    }

    return NextResponse.json({
      success: true,
      message: "Recording stopped",
    });
  }, "stream");
}
