import { bookingIsFrozen } from "@/lib/payments/dispute-guard";
import { Prisma } from "@prisma/client";

import { settleLapsedProposal } from "@/lib/booking/reschedule-lapse";
import { isReleasedForReschedule } from "@/utils/scheduling-engine/types";
import prisma from "@/lib/prisma";
import {
  liveParticipant,
  NOT_COLLABORATOR_ROW,
  paidParticipant,
} from "@/lib/booking/participants";
import {
  readSessionsReturnedToSeats,
  SESSION_REFUNDED_ROOM_MESSAGE,
} from "@/lib/booking/session-number-refunds";
import { mayHostSession } from "@/lib/enterprise/membership-guards";
import { isPresenterRole, isSpeakingCrew } from "@/lib/collaborators/roles";
import { planWhere, teamPlanOf, type PlanRef } from "@/lib/collaborators/team";
import { checkConsent } from "@/lib/compliance/dpdp";
import { PURPOSE_CODES } from "@/lib/compliance/purpose-codes";
import {
  getStreamVideoClient,
  isStreamConfigured,
  withStreamCircuitBreaker,
} from "@/lib/stream-client";
import {
  parseOccurrenceIdFromCallId,
  STREAM_CALL_TYPE,
  toCallId,
} from "@/lib/stream/call-cid";
import {
  LEARNER_JOIN_WINDOW_MS,
  EXPERT_JOIN_WINDOW_MS,
  REJOIN_GRACE_MS,
  getOccurrenceJoinState,
  isDeadOccurrence,
  type JoinableOccurrence,
} from "@/lib/appointments/occurrences";
import {
  isCancelledLikeStatus,
  isCompletedLikeStatus,
  isConfirmedStatus,
} from "@/lib/appointments/status";
import { withParentPlan } from "@/lib/booking/extra-sessions";
import { resolveRoomEndsAt } from "@/lib/meetings/duration-cap";
import {
  endAllowsHostReopen,
  endBlocksRejoin,
} from "@/lib/meetings/end-reasons";
import { PERSONA_PROFILE_SELECT, personaProfileIds } from "@/lib/auth/personas";
import { isId } from "@/schemas/common/id";

/** Server-side meeting access role granted to an authorized caller. */
export type MeetingRole = "host" | "participant" | null;

/** Machine-readable access verdict used by API routes to select HTTP status codes. */
export type MeetingAccessReason = "granted" | "not_found" | "unauthorized";

interface MeetingNotFound {
  hasAccess: false;
  role: null;
  message: string;
  reason: "not_found";
}

interface MeetingResolved {
  hasAccess: boolean;
  role: MeetingRole;
  message: string;
  reason: "granted" | "unauthorized";
  code?: "CONSENT_REQUIRED" | "TOO_EARLY" | "SESSION_ENDED";
  startsAt?: string | null;
  endsAt?: string | null;
  canReopen?: boolean;
  /** An accepted presenter collaborator on a webinar or class plan, not the plan owner. */
  coPresenter?: boolean;
  /** A co-presenter of a session that names its own expert: they start the broadcast from the booked start on. */
  startsLiveAtBookedTime?: boolean;
  /** An accepted speaking-crew collaborator: a participant who publishes audio and video on joining. */
  speakingCrew?: boolean;
  /** Set when access rests on an accepted collaboration alone: the plan it is on. */
  collaboratorOf?: PlanRef;
  streamCallId: string;
  meetingId: string;
  appointment: MeetingAppointment;
  occurrence?: ResolvedMeeting["occurrence"];
}

export type MeetingAccess = MeetingNotFound | MeetingResolved;

type ResolvedMeeting = NonNullable<Awaited<ReturnType<typeof loadMeeting>>>;
export type MeetingAppointment = ResolvedMeeting["occurrence"]["appointment"];

/** The two kinds of booking that may have extra sessions. */
const SOLD_PLAN_INCLUDE = {
  mentorship: {
    include: {
      mentorshipPlan: {
        select: {
          screenShare: true,
          title: true,
          organizationId: true,
          expertProfileId: true,
          recordingEnabled: true,
          expertProfile: { select: { userId: true } },
        },
      },
    },
  },
  class: {
    include: {
      classPlan: {
        select: {
          screenShare: true,
          id: true,
          title: true,
          maxParticipants: true,
          organizationId: true,
          expertProfileId: true,
          recordingEnabled: true,
          expertProfile: { select: { userId: true } },
        },
      },
    },
  },
} satisfies Prisma.AppointmentInclude;

const MEETING_SESSION_INCLUDE = {
  occurrence: {
    include: {
      appointment: {
        include: {
          consultation: {
            include: {
              consultationPlan: {
                select: {
                  screenShare: true,
                  title: true,
                  organizationId: true,
                  expertProfileId: true,
                  recordingEnabled: true,
                  expertProfile: { select: { userId: true } },
                },
              },
            },
          },
          webinar: {
            include: {
              webinarPlan: {
                select: {
                  screenShare: true,
                  id: true,
                  title: true,
                  organizationId: true,
                  expertProfileId: true,
                  recordingEnabled: true,
                  expertProfile: { select: { userId: true } },
                },
              },
            },
          },
          ...SOLD_PLAN_INCLUDE,
          // An extra session is entered by its class's or mentorship's rules.
          extraOf: { include: SOLD_PLAN_INCLUDE },
          trial: {
            select: {
              expertProfileId: true,
              status: true,
              mentorshipPlan: {
                select: {
                  title: true,
                  organizationId: true,
                  expertProfileId: true,
                  recordingEnabled: true,
                  expertProfile: { select: { userId: true } },
                },
              },
            },
          },
        },
      },
    },
  },
} satisfies Prisma.MeetingInclude;

async function readMeeting(callId: string) {
  const direct = await prisma.meeting.findUnique({
    where: { streamCallId: callId },
    relationLoadStrategy: "join",
    include: MEETING_SESSION_INCLUDE,
  });
  if (direct) return direct;

  if (isId(callId)) {
    return prisma.meeting.findUnique({
      where: { id: callId },
      relationLoadStrategy: "join",
      include: MEETING_SESSION_INCLUDE,
    });
  }

  const occurrenceId = parseOccurrenceIdFromCallId(callId);
  if (!occurrenceId) return null;

  return prisma.meeting.findUnique({
    where: { appointmentOccurrenceId: occurrenceId },
    relationLoadStrategy: "join",
    include: MEETING_SESSION_INCLUDE,
  });
}

async function loadMeeting(callId: string) {
  const meeting = await readMeeting(callId);
  if (!meeting?.occurrence.appointment.extraOf) return meeting;
  const { occurrence } = meeting;
  return {
    ...meeting,
    occurrence: {
      ...occurrence,
      appointment: withParentPlan(occurrence.appointment),
    },
  };
}

/** Verifies whether the user holds active DPDP consent for Stream video/chat processing. */
export async function hasStreamConsent(userId: string): Promise<boolean> {
  return checkConsent({
    userId,
    purposeCode: PURPOSE_CODES.STREAM_DATA_PROCESSING,
  });
}

function bookingStatusRefusal(status: string | null): string | null {
  if (!status) return null;
  if (isConfirmedStatus(status) || isCompletedLikeStatus(status)) return null;
  return isCancelledLikeStatus(status)
    ? "This booking is no longer active."
    : "This session is not confirmed yet.";
}

export type GatedOccurrence = JoinableOccurrence & {
  meeting: {
    id: string;
    endedAt: Date | null;
    endedReason: string | null;
    extendedSeconds: number;
  };
};

/** Evaluates the end-reason policy, then the room-time window and live-room rejoin rules. */
export async function meetingPolicyRefusal(args: {
  occurrence: GatedOccurrence;
  role: Exclude<MeetingRole, null>;
  streamCallId: string;
}): Promise<{ message: string; code?: "TOO_EARLY" | "SESSION_ENDED" } | null> {
  const now = new Date();
  const { occurrence } = args;
  if (isDeadOccurrence(occurrence)) {
    return { message: "This session has no active time slot." };
  }

  const roomEndsAt = occurrence.endsAt
    ? resolveRoomEndsAt(occurrence.endsAt, occurrence.meeting.extendedSeconds)
    : null;
  const state = getOccurrenceJoinState(
    { ...occurrence, endsAt: roomEndsAt },
    {
      joinWindowMs:
        args.role === "host" ? EXPERT_JOIN_WINDOW_MS : LEARNER_JOIN_WINDOW_MS,
      rejoinGraceMs: 0,
      now,
    },
  );

  if (state === "disabled") {
    return {
      message: occurrence.isTentative
        ? "This session is not confirmed yet."
        : "This session is no longer available.",
    };
  }
  // A room whose end a join can neither continue nor rebuild is closed to everyone.
  if (endBlocksRejoin(occurrence.meeting)) {
    return { message: "This session has ended.", code: "SESSION_ENDED" };
  }

  switch (state) {
    case "countdown":
      return {
        message: `Join opens ${
          (args.role === "host"
            ? EXPERT_JOIN_WINDOW_MS
            : LEARNER_JOIN_WINDOW_MS) / 60000
        } minutes before the start time.`,
        code: "TOO_EARLY",
      };
    case "ended": {
      if (roomEndsAt && now.getTime() <= roomEndsAt.getTime() + REJOIN_GRACE_MS)
        return null;

      if (await callHasLiveParticipants(args.streamCallId)) return null;

      return { message: "This session has ended.", code: "SESSION_ENDED" };
    }
    default:
      return null;
  }
}

/** Checks Stream for active participants when evaluating rejoin requests past the grace window. */
async function callHasLiveParticipants(streamCallId: string): Promise<boolean> {
  if (!isStreamConfigured()) return false;
  try {
    const { call: state } = await withStreamCircuitBreaker(() =>
      getStreamVideoClient()
        .video.call(STREAM_CALL_TYPE, toCallId(streamCallId))
        .get(),
    );
    if (state.ended_at) return false;
    return (state.session?.participants?.length ?? 0) > 0;
  } catch {
    return false;
  }
}

export async function resolveMeetingAccess(
  callId: string,
  userId: string,
): Promise<MeetingAccess> {
  let meeting = await loadMeeting(callId);
  // A session whose move lapsed unanswered is the original again from that instant.
  if (meeting && isReleasedForReschedule(meeting.occurrence)) {
    // Reloaded either way: a concurrent join may have settled it first.
    await settleLapsedProposal(meeting.occurrence.appointment.id);
    meeting = await loadMeeting(callId);
  }

  if (!meeting) {
    return {
      hasAccess: false,
      role: null,
      message: "Meeting not found",
      reason: "not_found",
    };
  }

  const streamCallId = meeting.streamCallId;
  const meetingId = meeting.id;
  const appointment = meeting.occurrence.appointment;

  const userProfile = await prisma.user
    .findUnique({
      where: { id: userId },
      select: PERSONA_PROFILE_SELECT,
      relationLoadStrategy: "join",
    })
    .then((row) => row && { ...row, ...personaProfileIds(row) });

  // A group-event room opens on the seat alone, so it needs a fulfilled entitlement
  // (`paidParticipant`); a 1:1 is also gated by its own booking status.
  const isGroupEvent = Boolean(appointment.webinar || appointment.class);
  // An extra's seat is the seat on its class or mentorship, read at the moment of joining.
  const seatBooking = appointment.extraOf ?? appointment;
  const seat = await prisma.appointmentParticipant.findFirst({
    where: {
      appointmentId: seatBooking.id,
      ...(isGroupEvent ? paidParticipant(userId) : liveParticipant(userId)),
      ...NOT_COLLABORATOR_ROW,
    },
    select: { id: true },
  });
  const isParticipant = seat !== null;

  const plan =
    appointment.consultation?.consultationPlan ??
    appointment.mentorship?.mentorshipPlan ??
    appointment.webinar?.webinarPlan ??
    appointment.class?.classPlan ??
    appointment.trial?.mentorshipPlan ??
    null;
  const expertProfileId =
    appointment.consultation?.consultationPlan?.expertProfileId ??
    appointment.mentorship?.mentorshipPlan?.expertProfileId ??
    appointment.webinar?.webinarPlan?.expertProfileId ??
    appointment.class?.classPlan?.expertProfileId ??
    appointment.trial?.expertProfileId ??
    null;
  const occurrenceExpertProfileId = meeting.occurrence.expertProfileId ?? null;

  const grant = async (
    role: Exclude<MeetingRole, null>,
    message: string,
    staff: {
      coPresenter?: boolean;
      startsLiveAtBookedTime?: boolean;
      speakingCrew?: boolean;
      collaboratorOf?: PlanRef;
    } = {},
  ): Promise<MeetingAccess> => {
    const bookingStatus =
      appointment.consultation?.status ??
      appointment.mentorship?.status ??
      appointment.webinar?.status ??
      appointment.class?.status ??
      appointment.trial?.status ??
      null;
    const statusRefusal = bookingStatusRefusal(bookingStatus);
    if (statusRefusal || appointment.deletedAt || seatBooking.deletedAt) {
      return {
        hasAccess: false,
        role: null,
        message: statusRefusal ?? "This booking is no longer active.",
        reason: "unauthorized",
        streamCallId,
        meetingId,
        appointment,
        occurrence: meeting.occurrence,
      };
    }
    if (!(await hasStreamConsent(userId))) {
      return {
        hasAccess: false,
        role: null,
        message:
          "Consent for live video processing is required to join this session.",
        reason: "unauthorized",
        code: "CONSENT_REQUIRED",
        streamCallId,
        meetingId,
        appointment,
        occurrence: meeting.occurrence,
      };
    }
    const refusal = await meetingPolicyRefusal({
      occurrence: {
        ...meeting.occurrence,
        meeting: {
          id: meeting.id,
          endedAt: meeting.endedAt,
          endedReason: meeting.endedReason,
          extendedSeconds: meeting.extendedSeconds,
        },
      },
      role,
      streamCallId,
    });
    if (refusal) {
      const occStart = new Date(meeting.occurrence.startsAt);
      const occEnd = meeting.occurrence.endsAt
        ? new Date(meeting.occurrence.endsAt)
        : new Date(occStart.getTime() + 60 * 60 * 1000);
      const roomEndsAt = resolveRoomEndsAt(occEnd, meeting.extendedSeconds);
      const canReopen =
        role === "host" &&
        refusal.code === "SESSION_ENDED" &&
        endAllowsHostReopen(meeting) &&
        !isDeadOccurrence(meeting.occurrence) &&
        Date.now() <= roomEndsAt.getTime() + REJOIN_GRACE_MS;

      return {
        hasAccess: false,
        role: null,
        message: refusal.message,
        reason: "unauthorized",
        ...(refusal.code ? { code: refusal.code } : {}),
        startsAt: occStart.toISOString(),
        endsAt: occEnd.toISOString(),
        canReopen,
        streamCallId,
        meetingId,
        appointment,
        occurrence: meeting.occurrence,
      };
    }
    return {
      hasAccess: true,
      role,
      message,
      reason: "granted",
      ...(staff.coPresenter ? { coPresenter: true } : {}),
      ...(staff.startsLiveAtBookedTime ? { startsLiveAtBookedTime: true } : {}),
      ...(staff.speakingCrew ? { speakingCrew: true } : {}),
      ...(staff.collaboratorOf ? { collaboratorOf: staff.collaboratorOf } : {}),
      streamCallId,
      meetingId,
      appointment,
      occurrence: meeting.occurrence,
    };
  };

  const callerProfileId = userProfile?.expertProfileId;
  const mayHost =
    !!callerProfileId && (await mayHostSession(prisma, plan, callerProfileId));
  const deliversSession =
    !!callerProfileId &&
    (callerProfileId === expertProfileId ||
      callerProfileId === occurrenceExpertProfileId);
  if (deliversSession && mayHost) {
    return grant("host", "Access granted as meeting host");
  }

  if (callerProfileId && mayHost) {
    const teamPlan = teamPlanOf(appointment);
    if (teamPlan) {
      const collab = await prisma.collaborator.findFirst({
        where: {
          expertProfileId: callerProfileId,
          status: "ACCEPTED",
          expertProfile: { deletedAt: null },
          ...planWhere(teamPlan),
        },
        select: { id: true, role: true },
      });
      if (collab) {
        return isPresenterRole(collab.role)
          ? grant("host", "Access granted as accepted co-presenter", {
              coPresenter: true,
              // With nobody named to host it, the co-presenter keeps the early start.
              startsLiveAtBookedTime: Boolean(
                expertProfileId ?? occurrenceExpertProfileId,
              ),
              collaboratorOf: teamPlan,
            })
          : grant("participant", "Access granted as accepted collaborator", {
              speakingCrew: isSpeakingCrew(collab.role),
              collaboratorOf: teamPlan,
            });
      }
    }
  }

  // The expert's own row on a 1:1 is no learner's seat, so it admits nobody the rule refused.
  if (isParticipant && !deliversSession) {
    // A class or webinar seat whose own payment is under a bank dispute is
    // suspended until the verdict; the event runs on for every other seat.
    if (
      isGroupEvent &&
      (await bookingIsFrozen(prisma, { appointmentId: seatBooking.id, userId }))
    ) {
      return {
        hasAccess: false,
        role: null,
        message:
          "Your payment for this seat is under a bank dispute, so you can't join until the bank decides.",
        reason: "unauthorized",
        streamCallId,
        meetingId,
        appointment,
        occurrence: meeting.occurrence,
      };
    }
    if (
      appointment.class &&
      !appointment.extraOf &&
      (await readSessionsReturnedToSeats(prisma, appointment.id, [userId]))(
        userId,
        meeting.occurrence.ordinal,
      )
    ) {
      return {
        hasAccess: false,
        role: null,
        message: SESSION_REFUNDED_ROOM_MESSAGE,
        reason: "unauthorized",
        streamCallId,
        meetingId,
        appointment,
        occurrence: meeting.occurrence,
      };
    }
    return grant("participant", "Access granted as participant");
  }

  return {
    hasAccess: false,
    role: null,
    message: deliversSession
      ? "Only an active expert of the organisation that offers this session can host it."
      : "You are not authorized to join this meeting",
    reason: "unauthorized",
    streamCallId,
    meetingId,
    appointment,
    occurrence: meeting.occurrence,
  };
}
