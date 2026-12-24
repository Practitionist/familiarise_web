/**
 * Stop Recording API Route
 * POST /api/stream/recordings/stop
 *
 * Stops recording for a video call. Only consultants can stop recordings.
 */

import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { stopRecordingNow } from "@/lib/stream/recording-stop";
import { getMeetingOwnershipInfo } from "@/lib/stream/recording-utils";
import prisma from "@/lib/prisma";
import {
  answerFileRoute,
  fileApiError,
  parseJsonBody,
} from "@/lib/documents/api-error";

import { getSession } from "@/lib/auth-server";
const stopRecordingSchema = z.object({
  meetingId: z.string().min(1, "Meeting session ID is required"),
});

export async function POST(req: NextRequest) {
  return answerFileRoute(async () => {
    const session = await getSession();
    if (!session?.user) return fileApiError("UNAUTHORIZED");

    // Capability, not PlatformRole (#org-appts): anyone who OWNS a consultantProfile
    // (incl. an org EXPERT whose marketplace identity is LEARNER) may control
    // their own recordings — the per-appointment ownership check below is the
    // real authz. ADMIN/STAFF are handled by that check too.
    if (!session.user.expertProfileId) return fileApiError("FORBIDDEN");

    const { meetingId } = await parseJsonBody(req, stopRecordingSchema);

    // Verify the meeting session exists
    const meeting = await prisma.meeting.findUnique({
      relationLoadStrategy: "join",
      where: { id: meetingId },
      include: {
        occurrence: {
          include: {
            appointment: {
              include: {
                webinar: {
                  include: {
                    webinarPlan: {
                      select: {
                        expertProfileId: true,
                        // #1580 C-P1-4 — the accepted co-presenter may stop too.
                        collaborators: {
                          where: {
                            status: "ACCEPTED" as const,
                            expertProfile: { deletedAt: null },
                          },
                          select: { expertProfileId: true, role: true },
                        },
                      },
                    },
                  },
                },
                class: {
                  include: {
                    classPlan: {
                      select: {
                        expertProfileId: true,
                        // #1580 C-P1-4 — the accepted co-presenter may stop too.
                        collaborators: {
                          where: {
                            status: "ACCEPTED" as const,
                            expertProfile: { deletedAt: null },
                          },
                          select: { expertProfileId: true, role: true },
                        },
                      },
                    },
                  },
                },
                // #1134 P1-6 — mirror the start route: without these the owner
                // of a 1:1 cannot stop a recording they were able to start.
                consultation: {
                  include: {
                    consultationPlan: {
                      select: {
                        expertProfileId: true,
                      },
                    },
                  },
                },
                mentorship: {
                  include: {
                    mentorshipPlan: {
                      select: {
                        expertProfileId: true,
                      },
                    },
                  },
                },
                trial: {
                  include: {
                    mentorshipPlan: {
                      select: {
                        expertProfileId: true,
                      },
                    },
                  },
                },
              },
            },
          },
        },
      },
    });

    if (!meeting) return fileApiError("NOT_FOUND");

    // Look up consultant profile for the logged-in user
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

    // Verify the consultant owns this appointment using helper function
    const { isOwner } = getMeetingOwnershipInfo(
      normalizedMeeting,
      expertProfile?.id,
    );

    if (!isOwner) return fileApiError("FORBIDDEN");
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
