/**
 * Recording consent is opt-in: a person's voice or picture may be recorded only on their own
 * standing yes to the current notice, and no answer means no. A 1:1 needs a yes from every
 * learner. A webinar or class needs one from everyone who can be heard; a learner who only
 * watches is not in the recording and needs none.
 */

import { RecordingConsentDecision } from "@prisma/client";

import prisma from "@/lib/prisma";
import { liveLearnerSeat } from "@/lib/booking/participants";
import { isPresenterRole, isSpeakingCrew } from "@/lib/collaborators/roles";
import type { RoomStanding } from "@/lib/meetings/call-roles";
import { readStageHolders } from "@/lib/meetings/stage-holders";
import type {
  ConsentAudience,
  ConsentRegime,
  RecordingNotice,
} from "@/lib/stream/recording-consent-contract";
import {
  isRecordingEnabledForAppointment,
  type AppointmentWithOwnership,
} from "@/lib/stream/recording-utils";

/** Bump when the notice promises something different; answers to an older notice then stop counting. */
export const RECORDING_NOTICE_VERSION = 2;

export function consentRegimeFor(
  appointment: { webinar?: unknown; class?: unknown } | null | undefined,
): ConsentRegime {
  return appointment?.webinar || appointment?.class ? "GROUP" : "ONE_TO_ONE";
}

interface ConsentAnswer {
  userId: string;
  decision: RecordingConsentDecision;
  noticeVersion: number;
}

const isStandingYes = (answer: Omit<ConsentAnswer, "userId">): boolean =>
  answer.decision === RecordingConsentDecision.GRANTED &&
  answer.noticeVersion === RECORDING_NOTICE_VERSION;

export interface ConsentRefusal {
  code: "RECORDING_CONSENT_MISSING" | "RECORDING_DECLINED";
  /** How many people have not said yes; never who. */
  waiting: number;
}

/**
 * The one consent rule for recording a session, live or uploaded. Only a 1:1 says that
 * someone declined; in a group a no reads like no answer, so refusing stays private.
 */
export function consentRefusal(
  regime: ConsentRegime,
  answers: readonly ConsentAnswer[],
  requiredUserIds: Iterable<string>,
): ConsentRefusal | null {
  const yes = new Set(answers.filter(isStandingYes).map((a) => a.userId));
  const required = new Set(requiredUserIds);
  const waiting = [...required].filter((id) => !yes.has(id)).length;
  if (
    regime === "ONE_TO_ONE" &&
    answers.some((a) => a.decision === RecordingConsentDecision.DECLINED)
  ) {
    return { code: "RECORDING_DECLINED", waiting };
  }
  if (waiting > 0) return { code: "RECORDING_CONSENT_MISSING", waiting };
  // A 1:1 with nobody seated has nobody whose yes would allow it.
  return regime === "ONE_TO_ONE" && required.size === 0
    ? { code: "RECORDING_CONSENT_MISSING", waiting: 1 }
    : null;
}

const groupPlanSelect = {
  select: {
    expertProfile: { select: { id: true, userId: true } },
    collaborators: {
      where: {
        status: "ACCEPTED" as const,
        expertProfile: { deletedAt: null },
      },
      select: { role: true, expertProfile: { select: { userId: true } } },
    },
  },
};

function loadConsentRoom(meetingId: string) {
  return prisma.meeting.findUniqueOrThrow({
    relationLoadStrategy: "join",
    where: { id: meetingId },
    select: {
      streamCallId: true,
      recordingConsents: {
        select: { userId: true, decision: true, noticeVersion: true },
      },
      occurrence: {
        select: {
          expertProfileId: true,
          appointment: {
            select: {
              participants: {
                where: liveLearnerSeat(),
                select: { userId: true },
              },
              webinar: { select: { webinarPlan: groupPlanSelect } },
              class: { select: { classPlan: groupPlanSelect } },
            },
          },
        },
      },
    },
  });
}

type ConsentRoom = Awaited<ReturnType<typeof loadConsentRoom>>;

const groupPlanOf = (room: ConsentRoom) =>
  room.occurrence.appointment.webinar?.webinarPlan ??
  room.occurrence.appointment.class?.classPlan ??
  null;

/** The user ids that may press Record in a webinar or class: its owner, the occurrence's host and the presenters. */
async function groupHostIds(room: ConsentRoom): Promise<Set<string>> {
  const plan = groupPlanOf(room);
  const hosts = new Set<string>();
  if (plan?.expertProfile) hosts.add(plan.expertProfile.userId);
  const assigned = room.occurrence.expertProfileId;
  if (assigned && assigned !== plan?.expertProfile?.id) {
    const profile = await prisma.expertProfile.findUnique({
      where: { id: assigned },
      select: { userId: true },
    });
    if (profile) hosts.add(profile.userId);
  }
  for (const { role, expertProfile } of plan?.collaborators ?? []) {
    if (isPresenterRole(role)) hosts.add(expertProfile.userId);
  }
  return hosts;
}

/** Everyone who can be heard in a webinar or class: its hosts, its speaking crew and whoever is on stage. */
async function audibleGroupIds(room: ConsentRoom): Promise<Set<string>> {
  const audible = await groupHostIds(room);
  for (const { role, expertProfile } of groupPlanOf(room)?.collaborators ??
    []) {
    if (isSpeakingCrew(role)) audible.add(expertProfile.userId);
  }
  // An unreadable stage list throws, so a recording never starts on a guess.
  for (const id of await readStageHolders(room.streamCallId)) audible.add(id);
  return audible;
}

/**
 * Why `startedByUserId` may not record this room now, or null when everyone it would
 * capture has said yes. Pressing Record is that person's own yes.
 */
export async function recordingConsentRefusal(
  meetingId: string,
  startedByUserId: string,
): Promise<ConsentRefusal | null> {
  const room = await loadConsentRoom(meetingId);
  const { appointment } = room.occurrence;
  const regime = consentRegimeFor(appointment);
  if (regime === "ONE_TO_ONE") {
    return consentRefusal(
      regime,
      room.recordingConsents,
      appointment.participants.map((p) => p.userId),
    );
  }
  const required = await audibleGroupIds(room);
  required.delete(startedByUserId);
  return consentRefusal(regime, room.recordingConsents, required);
}

function audienceOf(
  regime: ConsentRegime,
  standing: RoomStanding,
): ConsentAudience {
  if (standing.role === "host" || standing.speakingCrew) return "SPEAKER";
  return regime === "GROUP" ? "VIEWER" : "LEARNER";
}

/** What the lobby and the room show this person about recording. */
export async function getRecordingNotice(
  meetingId: string,
  userId: string,
  standing: RoomStanding,
  appointment: AppointmentWithOwnership | null | undefined,
): Promise<RecordingNotice> {
  const regime = consentRegimeFor(appointment);
  const notice = {
    regime,
    audience: audienceOf(regime, standing),
    noticeVersion: RECORDING_NOTICE_VERSION,
  };
  const notAsked = {
    ...notice,
    required: false,
    decision: null,
    canChange: false,
  };
  if (!isRecordingEnabledForAppointment(appointment)) return notAsked;
  if (standing.role === "host") {
    if (regime === "ONE_TO_ONE") return notAsked;
    // A host is asked only when someone else could press Record.
    const hosts = await groupHostIds(await loadConsentRoom(meetingId));
    hosts.delete(userId);
    if (hosts.size === 0) return notAsked;
  }
  const decision = await currentAnswer(meetingId, userId);
  const recorded =
    regime === "ONE_TO_ONE" && decision === RecordingConsentDecision.DECLINED
      ? await prisma.meeting.count({
          where: { id: meetingId, recordingStartedAt: { not: null } },
        })
      : 0;
  return { ...notice, required: true, decision, canChange: recorded === 0 };
}

/** Saves a person's answer to the current notice; changing it moves the one row and its `decidedAt`. */
export async function recordRecordingConsent(
  meetingId: string,
  userId: string,
  decision: RecordingConsentDecision,
): Promise<void> {
  const answer = {
    decision,
    decidedAt: new Date(),
    noticeVersion: RECORDING_NOTICE_VERSION,
  };
  await prisma.recordingConsent.upsert({
    where: { meetingId_userId: { meetingId, userId } },
    create: { meetingId, userId, ...answer },
    update: answer,
  });
}

/** This person's answer to the current notice for this room; an answer to an older one is no answer. */
async function currentAnswer(
  meetingId: string,
  userId: string,
): Promise<RecordingConsentDecision | null> {
  const answer = await prisma.recordingConsent.findUnique({
    where: { meetingId_userId: { meetingId, userId } },
    select: { decision: true, noticeVersion: true },
  });
  return answer?.noticeVersion === RECORDING_NOTICE_VERSION
    ? answer.decision
    : null;
}

export async function allowsRecording(
  meetingId: string,
  userId: string,
): Promise<boolean> {
  return (
    (await currentAnswer(meetingId, userId)) ===
    RecordingConsentDecision.GRANTED
  );
}

/** True while a recording runs that this person has not allowed, so they may not be heard. */
export async function mustStaySilent(
  meetingId: string,
  userId: string,
): Promise<boolean> {
  const room = await prisma.meeting.findUnique({
    where: { id: meetingId },
    select: { isRecording: true },
  });
  return (
    room?.isRecording === true && !(await allowsRecording(meetingId, userId))
  );
}
