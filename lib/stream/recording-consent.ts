/**
 * Recording consent is opt-in: a person's voice or picture may be recorded only on their own
 * standing yes to the current notice, and no answer means no. A 1:1 needs a yes from every
 * learner. A host or anyone else who can be heard is waited for only while they are in the
 * room; out of it, they are silenced until they say yes. A viewer is not in the recording.
 */

import { RecordingConsentDecision } from "@prisma/client";

import prisma from "@/lib/prisma";
import { liveLearnerSeat } from "@/lib/booking/participants";
import { barredFromHosting } from "@/lib/enterprise/membership-guards";
import { isPresenterRole, isSpeakingCrew } from "@/lib/collaborators/roles";
import { connectedAmong } from "@/lib/stream/live-voices";
import type { RoomStanding } from "@/lib/meetings/call-roles";
import { readStageHolders } from "@/lib/meetings/stage-holders";
import type {
  ConsentAudience,
  ConsentRegime,
  RecordingNotice,
} from "@/lib/stream/recording-consent-contract";
import {
  hostProfileIds,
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

interface ConsentParties {
  /** The learners of a 1:1; none in a group, where a learner is a speaker or a viewer. */
  learners: readonly string[];
  /** Everyone else the recording would capture without their own act. */
  speakers: Iterable<string>;
  /** The hosts of a 1:1, whose no concerns only themselves. */
  hosts?: ReadonlySet<string>;
}

/**
 * The one consent rule for recording a session, live or uploaded. Only a 1:1 says that its
 * learner declined; a no from anyone else reads like no answer, so refusing stays private.
 */
export function consentRefusal(
  regime: ConsentRegime,
  answers: readonly ConsentAnswer[],
  { learners, speakers, hosts = new Set() }: ConsentParties,
): ConsentRefusal | null {
  const yes = new Set(answers.filter(isStandingYes).map((a) => a.userId));
  const required = new Set([...learners, ...speakers]);
  const missing = [...required].filter((id) => !yes.has(id)).length;
  if (regime === "GROUP") {
    return missing > 0
      ? { code: "RECORDING_CONSENT_MISSING", waiting: missing }
      : null;
  }
  const declined = answers.some(
    (a) =>
      a.decision === RecordingConsentDecision.DECLINED && !hosts.has(a.userId),
  );
  if (declined) return { code: "RECORDING_DECLINED", waiting: missing };
  // A 1:1 with nobody seated has nobody whose yes would allow it.
  const waiting = missing + (learners.length === 0 ? 1 : 0);
  return waiting > 0 ? { code: "RECORDING_CONSENT_MISSING", waiting } : null;
}

const planSelect = {
  select: {
    organizationId: true,
    expertProfileId: true,
    recordingEnabled: true,
  },
} as const;
const groupPlanSelect = {
  select: {
    ...planSelect.select,
    collaborators: {
      where: {
        status: "ACCEPTED" as const,
        expertProfile: { deletedAt: null },
      },
      select: {
        expertProfileId: true,
        role: true,
        expertProfile: { select: { userId: true } },
      },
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
              consultation: { select: { consultationPlan: planSelect } },
              mentorship: { select: { mentorshipPlan: planSelect } },
              trial: {
                select: { expertProfileId: true, mentorshipPlan: planSelect },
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

const collaboratorsOf = ({ occurrence: { appointment } }: ConsentRoom) =>
  (appointment.webinar?.webinarPlan ?? appointment.class?.classPlan)
    ?.collaborators ?? [];

const planOf = ({ occurrence: { appointment } }: ConsentRoom) =>
  appointment.webinar?.webinarPlan ??
  appointment.class?.classPlan ??
  appointment.consultation?.consultationPlan ??
  appointment.mentorship?.mentorshipPlan ??
  appointment.trial?.mentorshipPlan;

export async function userIdsOfProfiles(
  profileIds: readonly string[],
): Promise<string[]> {
  if (profileIds.length === 0) return [];
  const profiles = await prisma.expertProfile.findMany({
    where: { id: { in: [...profileIds] } },
    select: { userId: true },
  });
  return profiles.map((p) => p.userId);
}

/** The people who host the session itself: its plan's owner and whoever the occurrence is assigned to. */
async function sessionHostIds({ occurrence }: ConsentRoom) {
  return new Set(
    await userIdsOfProfiles(
      hostProfileIds(occurrence.appointment, occurrence.expertProfileId),
    ),
  );
}

/** The user ids behind a meeting's hosts, whose no never discards a 1:1 recording. */
export async function meetingHostIds(meetingId: string): Promise<Set<string>> {
  return sessionHostIds(await loadConsentRoom(meetingId));
}

/** Everyone who may press Record: the session's hosts and, in a webinar or class, its presenters. */
async function recorderIds(room: ConsentRoom): Promise<Set<string>> {
  const recorders = await sessionHostIds(room);
  for (const { role, expertProfile } of collaboratorsOf(room)) {
    if (isPresenterRole(role)) recorders.add(expertProfile.userId);
  }
  return recorders;
}

export interface RecordingConsentCheck {
  streamCallId: string;
  /** Why the room may not be recorded now, or null when everyone in it who would be captured has said yes. */
  refusal: ConsentRefusal | null;
  /** People without a yes nobody waits for, who must be silenced before a recording starts. */
  toSilence: string[];
}

/**
 * Whether `startedByUserId` may record this room now. Pressing Record is that person's own yes.
 * A learner of a 1:1 is waited for in or out of the room; everyone else only while Stream says they are in it,
 * and someone the plan's organisation has suspended never: they may not be heard, so they are silenced.
 */
export async function checkRecordingConsent(
  meetingId: string,
  startedByUserId: string,
): Promise<RecordingConsentCheck> {
  const room = await loadConsentRoom(meetingId);
  const { streamCallId, recordingConsents: answers, occurrence } = room;
  const regime = consentRegimeFor(occurrence.appointment);
  const audible = await recorderIds(room);
  const hosts = new Set(audible);
  if (regime === "GROUP") {
    for (const { role, expertProfile } of collaboratorsOf(room)) {
      if (isSpeakingCrew(role)) audible.add(expertProfile.userId);
    }
    // An unreadable stage list throws, so a recording never starts on a guess.
    for (const id of await readStageHolders(streamCallId)) audible.add(id);
  }
  audible.delete(startedByUserId);
  for (const answer of answers) {
    if (isStandingYes(answer)) audible.delete(answer.userId);
  }
  const withoutYes = [...audible];
  const barred = await barredFromHosting(prisma, planOf(room), withoutYes);
  const connected = await connectedAmong(
    streamCallId,
    withoutYes.filter((id) => !barred.has(id)),
  );
  return {
    streamCallId,
    refusal: consentRefusal(regime, answers, {
      learners:
        regime === "ONE_TO_ONE"
          ? occurrence.appointment.participants.map((p) => p.userId)
          : [],
      speakers: connected,
      hosts,
    }),
    toSilence: withoutYes.filter((id) => !connected.has(id)),
  };
}

function audienceOf(
  regime: ConsentRegime,
  standing: RoomStanding,
): ConsentAudience {
  if (regime === "ONE_TO_ONE") {
    return standing.role === "host" ? "HOST" : "LEARNER";
  }
  return standing.role === "host" || standing.speakingCrew
    ? "SPEAKER"
    : "VIEWER";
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
    // A host is asked only when someone else could press Record.
    const recorders = await recorderIds(await loadConsentRoom(meetingId));
    recorders.delete(userId);
    if (recorders.size === 0) return notAsked;
  }
  const decision = await currentAnswer(meetingId, userId);
  const discarded =
    notice.audience === "LEARNER" &&
    decision === RecordingConsentDecision.DECLINED
      ? await prisma.meeting.count({
          where: { id: meetingId, recordingStartedAt: { not: null } },
        })
      : 0;
  return { ...notice, required: true, decision, canChange: discarded === 0 };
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
