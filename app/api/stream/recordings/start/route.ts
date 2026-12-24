/**
 * Start Recording API Route
 * POST /api/stream/recordings/start
 *
 * Starts recording for a video call. Only consultants can start recordings.
 */

import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import {
  LiveRoomUnavailableError,
  silenceMembers,
} from "@/lib/stream/live-voices";
import { RecordingService } from "@/lib/stream/recording-service";
import {
  checkRecordingConsent,
  learnerRefusal,
  type ConsentRefusal,
  type RecordingConsentCheck,
} from "@/lib/stream/recording-consent";
import {
  claimRecording,
  confirmRecordingStart,
  orderRecordingStop,
  releaseClaim,
  settleVoice,
} from "@/lib/stream/recording-stop";
import { mayHostSession } from "@/lib/enterprise/membership-guards";
import { getMeetingOwnershipInfo } from "@/lib/stream/recording-utils";
import prisma from "@/lib/prisma";
import { streamLogger } from "@/lib/stream-logger";
import {
  answerFileRoute,
  fileApiError,
  parseJsonBody,
} from "@/lib/documents/api-error";

import { getSession } from "@/lib/auth-server";
/** A room records only while unended and its session is still scheduled and unclassified. */
const RECORDABLE_ROOM_WHERE = {
  endedAt: null,
  occurrence: {
    completionStatus: "SCHEDULED" as const,
    outcome: null,
    deletedAt: null,
  },
};

function isRecordableRoom(meeting: {
  endedAt: Date | null;
  occurrence: {
    completionStatus: string;
    outcome: string | null;
    deletedAt: Date | null;
  };
}): boolean {
  return (
    meeting.endedAt === null &&
    meeting.occurrence.completionStatus === "SCHEDULED" &&
    meeting.occurrence.outcome === null &&
    meeting.occurrence.deletedAt === null
  );
}

const startRecordingSchema = z.object({
  meetingId: z.string().min(1, "Meeting session ID is required"),
});

function normalizeTrialMeeting<
  T extends {
    occurrence?: {
      appointment?: {
        trial?: unknown;
        mentorship?: unknown;
      } | null;
    } | null;
  },
>(meeting: T): T {
  const appointment = meeting.occurrence?.appointment;
  if (!appointment?.trial || appointment.mentorship) {
    return meeting;
  }
  return {
    ...meeting,
    occurrence: {
      ...meeting.occurrence,
      appointment: {
        ...appointment,
        mentorship: appointment.trial,
      },
    },
  };
}

export async function POST(req: NextRequest) {
  return answerFileRoute(async () => {
    const session = await getSession();
    if (!session?.user) return fileApiError("UNAUTHORIZED");

    // Capability, not PlatformRole (#org-appts): owning a consultantProfile is what
    // matters (an org EXPERT counts); the per-appointment ownership check below
    // is the real authz.
    if (!session.user.expertProfileId) return fileApiError("FORBIDDEN");

    const { meetingId } = await parseJsonBody(req, startRecordingSchema);

    // Verify the meeting session exists and belongs to consultant's appointment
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
                        organizationId: true,
                        recordingEnabled: true,
                        // #1580 C-P1-4 — the accepted co-presenter may record too.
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
                        organizationId: true,
                        recordingEnabled: true,
                        // #1580 C-P1-4 — the accepted co-presenter may record too.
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
                // #1134 P1-6 — without these two the resolver sees no plan for a
                // 1:1, so the actual owner fails isAppointmentOwner and start
                // returns 403. Recording a consultation was not disabled, it was
                // impossible.
                consultation: {
                  include: {
                    consultationPlan: {
                      select: {
                        expertProfileId: true,
                        organizationId: true,
                        recordingEnabled: true,
                      },
                    },
                  },
                },
                mentorship: {
                  include: {
                    mentorshipPlan: {
                      select: {
                        expertProfileId: true,
                        organizationId: true,
                        recordingEnabled: true,
                      },
                    },
                  },
                },
                trial: {
                  include: {
                    mentorshipPlan: {
                      select: {
                        expertProfileId: true,
                        organizationId: true,
                        recordingEnabled: true,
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

    const normalizedMeeting = normalizeTrialMeeting(meeting);

    // Verify the consultant owns this appointment using helper function
    const { isOwner, recordingEnabled } = getMeetingOwnershipInfo(
      normalizedMeeting,
      expertProfile?.id,
    );

    if (!isOwner || !expertProfile) return fileApiError("FORBIDDEN");
    const appt = meeting.occurrence.appointment;
    const plan =
      appt.webinar?.webinarPlan ??
      appt.class?.classPlan ??
      appt.consultation?.consultationPlan ??
      appt.mentorship?.mentorshipPlan ??
      appt.trial?.mentorshipPlan;
    if (!(await mayHostSession(prisma, plan, expertProfile.id))) {
      return fileApiError("FORBIDDEN");
    }
    if (!recordingEnabled) return fileApiError("RECORDING_NOT_ENABLED");

    const userId = session.user.id;
    const refuse = ({ code, waiting }: ConsentRefusal) => {
      streamLogger.info("Recording refused: consent is missing", {
        meetingId,
        waiting,
      });
      return fileApiError(code, { fields: { waiting } });
    };
    const roomUnavailable = (error: unknown) => {
      if (!(error instanceof LiveRoomUnavailableError)) throw error;
      streamLogger.warn("Recording refused: the live room was not readable", {
        meetingId,
        error: error.cause instanceof Error ? error.cause.message : undefined,
      });
      return fileApiError("VENDOR_UNAVAILABLE");
    };
    try {
      const { refusal } = await checkRecordingConsent(meetingId, userId);
      if (refusal) return refuse(refusal);
    } catch (error) {
      return roomUnavailable(error);
    }

    if (!isRecordableRoom(meeting)) return fileApiError("APPOINTMENT_TERMINAL");
    // Pressing Record is the host's own yes, saved with the claim before anything is captured.
    const claim = await claimRecording(
      meetingId,
      userId,
      RECORDABLE_ROOM_WHERE,
    );
    if (!claim) return fileApiError("RECORDING_IN_PROGRESS");

    const taken: string[] = [];
    /** Gives back only the voices this start took, to those who may still be heard. */
    const giveVoicesBack = async (team: RecordingConsentCheck["team"]) => {
      for (const id of taken.filter((taken) => team.has(taken))) {
        await settleVoice(meetingId, meeting.streamCallId, id).catch(
          (error: unknown) =>
            streamLogger.warn("A voice waits for its next join", {
              meetingId,
              error: error instanceof Error ? error.message : String(error),
            }),
        );
      }
    };

    // Read the answers and the room again: whoever withdrew or arrived before the claim is seen here, and later ones
    // see the claim. Whoever is not waited for loses their voice before Stream begins, so arriving now captures nobody.
    let team: RecordingConsentCheck["team"] = new Set();
    try {
      const check = await checkRecordingConsent(meetingId, userId);
      if (check.refusal) {
        await releaseClaim(claim, meeting);
        return refuse(check.refusal);
      }
      team = check.team;
      await silenceMembers(check.streamCallId, check.toSilence, taken);
    } catch (error) {
      await releaseClaim(claim, meeting);
      await giveVoicesBack(team);
      return roomUnavailable(error);
    }

    // Start recording via Stream API (use DB-stored call ID, never trust client)
    const result = await RecordingService.startRecording(
      meeting.streamCallId,
      userId,
    );
    const confirmed =
      result.success && (await confirmRecordingStart(claim).catch(() => false));
    if (confirmed) {
      return NextResponse.json({ success: true, message: "Recording started" });
    }

    // A failed answer may still have started it, and a no may have crossed it: either way it stops.
    const stopped = await orderRecordingStop(meetingId, userId);
    await giveVoicesBack(team);
    streamLogger.warn("A recording start was not confirmed", {
      meetingId,
      stopped,
      error: result.error,
    });
    const refusal = await learnerRefusal(meetingId);
    return refusal ? refuse(refusal) : fileApiError("VENDOR_UNAVAILABLE");
  }, "stream");
}
