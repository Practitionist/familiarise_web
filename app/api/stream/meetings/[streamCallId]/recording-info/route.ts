/**
 * Meeting Recording Info API Route
 * GET /api/stream/meetings/[streamCallId]/recording-info
 *
 * Gets recording information for a meeting session.
 */

import { NextRequest, NextResponse } from "next/server";
import prisma from "@/lib/prisma";
import {
  liveParticipant,
  NOT_COLLABORATOR_ROW,
} from "@/lib/booking/participants";
import { isPaymentEntitled } from "@/lib/payments/utils/refund-balance";
import {
  isAppointmentOwner,
  isRecordingEnabledForAppointment,
} from "@/lib/stream/recording-utils";
import {
  auditOperatorRecordingAccess,
  resolveOperatorRecordingAccess,
} from "@/lib/stream/recording-operator-access";

import { getSession } from "@/lib/auth-server";
import * as Sentry from "@sentry/nextjs";
type RouteParams = {
  params: Promise<{
    streamCallId: string;
  }>;
};

export async function GET(req: NextRequest, { params }: RouteParams) {
  try {
    // Check authentication
    const session = await getSession();
    if (!session?.user) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const { streamCallId } = await params;

    // Find meeting session by streamCallId
    const meeting = await prisma.meeting.findUnique({
      where: { streamCallId },
      include: {
        occurrence: {
          include: {
            appointment: {
              include: {
                webinar: {
                  include: {
                    webinarPlan: {
                      select: {
                        recordingEnabled: true,
                        consultantProfileId: true,
                        // #1580 C-P1-4 — the accepted co-presenter reads recording state too.
                        collaborators: {
                          where: {
                            status: "ACCEPTED" as const,
                            consultantProfile: { deletedAt: null },
                          },
                          select: { consultantProfileId: true, role: true },
                        },
                      },
                    },
                  },
                },
                class: {
                  include: {
                    classPlan: {
                      select: {
                        recordingEnabled: true,
                        consultantProfileId: true,
                        // #1580 C-P1-4 — the accepted co-presenter reads recording state too.
                        collaborators: {
                          where: {
                            status: "ACCEPTED" as const,
                            consultantProfile: { deletedAt: null },
                          },
                          select: { consultantProfileId: true, role: true },
                        },
                      },
                    },
                  },
                },
                consultation: {
                  include: {
                    consultationPlan: {
                      // #1134 P1-6 — recordingEnabled is new on the 1:1 plans;
                      // without selecting it the resolver reports recording as
                      // unavailable for every consultation.
                      select: {
                        consultantProfileId: true,
                        recordingEnabled: true,
                      },
                    },
                    requestedBy: {
                      select: { userId: true },
                    },
                  },
                },
                subscription: {
                  include: {
                    subscriptionPlan: {
                      select: {
                        consultantProfileId: true,
                        recordingEnabled: true,
                      },
                    },
                    requestedBy: {
                      select: { userId: true },
                    },
                  },
                },
                trial: {
                  include: {
                    subscriptionPlan: {
                      select: {
                        consultantProfileId: true,
                        recordingEnabled: true,
                      },
                    },
                    consulteeProfile: {
                      select: { userId: true },
                    },
                  },
                },
              },
            },
          },
        },
      },
    });

    if (!meeting) {
      return NextResponse.json(
        { error: "Meeting session not found" },
        { status: 404 },
      );
    }

    const appointment = meeting.occurrence?.appointment;

    // Authorization check - verify user has access to this meeting
    const consultantProfileId =
      meeting.occurrence?.consultantProfileId ||
      appointment?.webinar?.webinarPlan?.consultantProfileId ||
      appointment?.class?.classPlan?.consultantProfileId ||
      appointment?.consultation?.consultationPlan?.consultantProfileId ||
      appointment?.subscription?.subscriptionPlan?.consultantProfileId ||
      appointment?.trial?.consultantProfileId ||
      appointment?.trial?.subscriptionPlan?.consultantProfileId;

    // Capability, not PlatformRole (#org-appts): an org EXPERT whose top-level role is CONSULTEE still owns recordings they delivered.
    // Access is granted if ANY independent path passes; each path is an
    // ownership/participation check, never a role gate.
    let hasAccess = false;
    // True when only the platform role let this caller through — drives the
    // audit write below.
    let viaOperatorGrant = false;

    // Holds a seat on the booking (either side) — #1554 roster probe.
    if (!hasAccess && appointment) {
      const seat = await prisma.appointmentParticipant.findFirst({
        where: {
          appointmentId: appointment.id,
          ...liveParticipant(session.user.id),
          ...NOT_COLLABORATOR_ROW,
        },
        select: { id: true },
      });
      hasAccess = seat !== null;
    }

    // Provider path: owns the consultant profile that delivered the session, or
    // co-presents it — the same predicate the start/stop routes use, so the room
    // shows the button to exactly the people the mutations admit (#1580 C-P1-4).
    if (
      !hasAccess &&
      (session.user.consultantProfileId === consultantProfileId ||
        isAppointmentOwner(
          appointment,
          session.user.consultantProfileId,
          meeting.occurrence?.consultantProfileId,
        ))
    ) {
      hasAccess = true;
    }

    // Attendee path: the requestedBy user for consultation/subscription/trial.
    if (!hasAccess) {
      const consulteeUserId =
        appointment?.consultation?.requestedBy?.userId ||
        appointment?.subscription?.requestedBy?.userId ||
        appointment?.trial?.consulteeProfile?.userId;
      hasAccess = consulteeUserId === session.user.id;
    }

    // Attendee path: paid enrollment for webinars/classes.
    if (!hasAccess) {
      const webinarId = appointment?.webinar?.id;
      const classId = appointment?.class?.id;

      if (webinarId || classId) {
        const enrollmentConditions = [];
        if (webinarId) {
          enrollmentConditions.push({ webinarId });
        }
        if (classId) {
          enrollmentConditions.push({ classId });
        }

        const enrollments = await prisma.payment.findMany({
          where: {
            userId: session.user.id,
            paymentStatus: "SUCCEEDED",
            appointment: {
              OR: enrollmentConditions,
            },
          },
          select: {
            amountPaise: true,
            refunds: { select: { amountPaise: true, status: true } },
          },
        });

        // #689 — a fully-refunded enrollment is no longer access.
        hasAccess = enrollments.some(isPaymentEntitled);
      }
    }

    // #1270 — the operator grant, resolved through BACKOFFICE_PERMISSIONS
    // rather than a bare `isPrivileged` so it is visible in the file that is
    // supposed to enumerate every back-office grant. Last, so an ADMIN or
    // STAFF member who is genuinely on this appointment is audited as a
    // participant (i.e. not at all) rather than as an operator reaching in.
    //
    // `recordings.read` is the whole grant needed here: this endpoint returns
    // recording STATE — enabled, running, who started it — and never a URL, so
    // there is nothing for `recordings.play` to gate.
    const operator = resolveOperatorRecordingAccess(session.user.role);
    if (!hasAccess && operator.canRead) {
      hasAccess = true;
      viaOperatorGrant = true;
    }

    if (!hasAccess) {
      return NextResponse.json({ error: "Access denied" }, { status: 403 });
    }

    if (viaOperatorGrant) {
      await auditOperatorRecordingAccess({
        actorUserId: session.user.id,
        actorRole: String(session.user.role),
        surface: "GET /api/stream/meetings/[streamCallId]/recording-info",
        // No URL is ever returned by this endpoint.
        played: false,
        meetingId: meeting.id,
        streamCallId: meeting.streamCallId,
        organizationId: meeting.organizationId ?? null,
      });
    }

    // #1134 P1-6 — one resolver for all four plan kinds. This used to be a
    // hand-rolled if/else over webinar and class with a comment explaining that
    // consultations and subscriptions "don't have recordingEnabled on their
    // plans" — true at the time, and the reason 1:1 recording was impossible
    // rather than merely off. They have it now, and the shared helper means
    // this can no longer disagree with the ownership check beside it.
    const recordingEnabled = isRecordingEnabledForAppointment(appointment);

    return NextResponse.json({
      meetingId: meeting.id,
      recordingEnabled,
      isRecording: meeting.isRecording,
      recordingStartedAt: meeting.recordingStartedAt,
      recordingStartedBy: meeting.recordingStartedBy,
    });
  } catch (error) {
    Sentry.captureException(
      error instanceof Error ? error : new Error(String(error)),
      { tags: { subsystem: "stream" } },
    );
    console.error("Error getting meeting recording info:", error);
    return NextResponse.json(
      { error: "Failed to get recording info" },
      { status: 500 },
    );
  }
}
