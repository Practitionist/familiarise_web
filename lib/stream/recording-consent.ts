/**
 * Recording consent is opt-in: a person's voice or picture may be recorded only on their own
 * standing yes to the current notice, and no answer means no. A 1:1 needs a yes from every
 * learner. A host or anyone else who can be heard is waited for only while they are in the
 * room; out of it, they are silenced until they say yes. A viewer is not in the recording.
 */

import { type Prisma, RecordingConsentDecision } from "@prisma/client";

import prisma, { type Tx } from "@/lib/prisma";
import { liveLearnerSeat } from "@/lib/booking/participants";
import { barredFromHosting } from "@/lib/enterprise/membership-guards";
import { isPresenterRole, isSpeakingCrew } from "@/lib/collaborators/roles";
import { connectedAmong, membersWithVoice } from "@/lib/stream/live-voices";
import {
  orderRecordingInTx,
  recordingStopOwed,
  type RecordingOrder,
} from "@/lib/stream/revocation-intents";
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

/** What an extra session takes from the class or mentorship it follows. */
const governedSelect = () =>
  ({
    participants: { where: liveLearnerSeat(), select: { userId: true } },
    mentorship: { select: { mentorshipPlan: planSelect } },
    class: { select: { classPlan: groupPlanSelect } },
  }) satisfies Prisma.AppointmentSelect;

/** The room with its answers, learners and plan; an extra session's learners and plan are its class's or mentorship's. */
async function loadConsentRoom(meetingId: string) {
  const { occurrence, ...room } = await prisma.meeting.findUniqueOrThrow({
    relationLoadStrategy: "join",
    where: { id: meetingId },
    select: {
      streamCallId: true,
      speakingUserIds: true,
      recordingConsents: {
        select: { userId: true, decision: true, noticeVersion: true },
      },
      occurrence: {
        select: {
          expertProfileId: true,
          appointment: {
            select: {
              ...governedSelect(),
              consultation: { select: { consultationPlan: planSelect } },
              trial: {
                select: { expertProfileId: true, mentorshipPlan: planSelect },
              },
              webinar: { select: { webinarPlan: groupPlanSelect } },
              extraOf: { select: governedSelect() },
            },
          },
        },
      },
    },
  });
  const { extraOf, ...own } = occurrence.appointment;
  return {
    ...room,
    occurrence: {
      expertProfileId: occurrence.expertProfileId,
      appointment: { ...own, ...extraOf },
    },
  };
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
  /** People in the room the start waits for. */
  waitedFor: string[];
  /** Hosts and speakers whose own place gives them a voice, so one taken for nothing is given back. */
  team: ReadonlySet<string>;
}

/**
 * Whether `startedByUserId` may record this room now. Pressing Record is that person's own yes.
 * A learner of a 1:1 is waited for in or out of the room; everyone else only while Stream says they are in it,
 * and someone the plan's organisation has suspended never: they may not be heard, so they are silenced.
 * So is anyone else Stream lets be heard whom none of our records expect to be.
 */
export async function checkRecordingConsent(
  meetingId: string,
  startedByUserId: string,
): Promise<RecordingConsentCheck> {
  const room = await loadConsentRoom(meetingId);
  const { streamCallId, recordingConsents: answers, occurrence } = room;
  const regime = consentRegimeFor(occurrence.appointment);
  const learners = learnersOf(room);
  const hosts = await recorderIds(room);
  const team = new Set(hosts);
  if (regime === "GROUP") {
    for (const { role, expertProfile } of collaboratorsOf(room)) {
      if (isSpeakingCrew(role)) team.add(expertProfile.userId);
    }
  }
  const audible = new Set(team);
  // An unreadable stage list throws, so a recording never starts on a guess.
  if (regime === "GROUP") {
    for (const id of await readStageHolders(streamCallId)) audible.add(id);
  }
  const agreed = new Set([
    startedByUserId,
    ...answers.filter(isStandingYes).map((a) => a.userId),
  ]);
  // The stage list can lose a class learner whose silence and new grant cross; `speakingUserIds` cannot.
  const unexpected = [
    ...new Set([
      ...(await membersWithVoice(streamCallId)),
      ...room.speakingUserIds,
    ]),
  ].filter(
    (id) => !audible.has(id) && !agreed.has(id) && !learners.includes(id),
  );
  const withoutYes = [...audible].filter((id) => !agreed.has(id));
  const barred = await barredFromHosting(prisma, planOf(room), withoutYes);
  const connected = await connectedAmong(
    streamCallId,
    withoutYes.filter((id) => !barred.has(id)),
  );
  return {
    streamCallId,
    refusal: consentRefusal(regime, answers, {
      learners,
      speakers: connected,
      hosts,
    }),
    toSilence: [
      ...withoutYes.filter((id) => !connected.has(id)),
      ...unexpected,
    ],
    waitedFor: [...connected],
    team: new Set([...team].filter((id) => !barred.has(id))),
  };
}

/** The learners whose yes a 1:1 needs; a group has none, its learners only watch. */
const learnersOf = ({ occurrence: { appointment } }: ConsentRoom): string[] =>
  consentRegimeFor(appointment) === "ONE_TO_ONE"
    ? appointment.participants.map((p) => p.userId)
    : [];

/** Why a 1:1's learners no longer allow a recording, or null; a group's people are silenced one by one instead. */
export async function learnerRefusal(
  meetingId: string,
): Promise<ConsentRefusal | null> {
  const room = await loadConsentRoom(meetingId);
  return consentRefusal(
    consentRegimeFor(room.occurrence.appointment),
    room.recordingConsents,
    {
      learners: learnersOf(room),
      speakers: [],
      hosts: await sessionHostIds(room),
    },
  );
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
    stopPending: false,
  };
  if (!isRecordingEnabledForAppointment(appointment)) return notAsked;
  if (standing.role === "host") {
    // A host is asked only when someone else could press Record.
    const recorders = await recorderIds(await loadConsentRoom(meetingId));
    recorders.delete(userId);
    if (recorders.size === 0) return notAsked;
  }
  const { recordingConsents, ...room } = await prisma.meeting.findUniqueOrThrow(
    {
      where: { id: meetingId },
      select: answerRoomSelect(userId),
    },
  );
  const answer = recordingConsents.at(0);
  if (
    notice.audience === "LEARNER" &&
    discardDecidedAt(room, answer) !== null
  ) {
    return {
      ...notice,
      required: true,
      decision: RecordingConsentDecision.DECLINED,
      canChange: false,
      stopPending: await recordingStopOwed(prisma, meetingId, userId),
    };
  }
  const decision =
    answer?.noticeVersion === RECORDING_NOTICE_VERSION ? answer.decision : null;
  return {
    ...notice,
    required: true,
    decision,
    canChange: true,
    stopPending:
      decision === RecordingConsentDecision.DECLINED &&
      (await recordingStopOwed(prisma, meetingId, userId)),
  };
}

const answerRoomSelect = (userId: string) =>
  ({
    isRecording: true,
    streamCallId: true,
    recordingStartedAt: true,
    recordingDiscardDecidedAt: true,
    recordingConsents: {
      where: { userId },
      select: { decision: true, decidedAt: true, noticeVersion: true },
    },
  }) as const;

/** When a 1:1 learner decided that the recording is discarded: their first no to it, under any version of the notice. */
function discardDecidedAt(
  room: {
    recordingStartedAt: Date | null;
    recordingDiscardDecidedAt: Date | null;
  },
  answer: { decision: RecordingConsentDecision; decidedAt: Date } | undefined,
): Date | null {
  if (room.recordingDiscardDecidedAt) return room.recordingDiscardDecidedAt;
  return room.recordingStartedAt &&
    answer?.decision === RecordingConsentDecision.DECLINED
    ? answer.decidedAt
    : null;
}

/** Every writer of an answer or of the recording claim takes this lock first, so each sees the other's commit. */
export async function lockRecordingRoom(
  tx: Tx,
  meetingId: string,
): Promise<void> {
  await tx.$queryRaw`SELECT 1 FROM "Meeting" WHERE "id" = ${meetingId}::uuid FOR UPDATE`;
}

/** Writes a person's answer to the current notice; changing it moves the one row and its `decidedAt`. */
export async function writeAnswerInTx(
  tx: Tx,
  meetingId: string,
  userId: string,
  decision: RecordingConsentDecision,
): Promise<void> {
  const answer = {
    decision,
    decidedAt: new Date(),
    noticeVersion: RECORDING_NOTICE_VERSION,
  };
  await tx.recordingConsent.upsert({
    where: { meetingId_userId: { meetingId, userId } },
    create: { meetingId, userId, ...answer },
    update: answer,
  });
}

export interface SavedAnswer {
  isRecording: boolean;
  streamCallId: string;
  /** The stop a no owes the running recording, until it is stopped or this person is silent. */
  order: RecordingOrder | null;
}

/**
 * Saves an answer with everything it decides, in one transaction: a 1:1 learner's no to a started
 * recording also discards it for good, and any no to a running one owes it a stop. Returns null when
 * a learner's yes would bring a discarded recording back.
 */
export async function saveRecordingAnswer(input: {
  meetingId: string;
  userId: string;
  decision: RecordingConsentDecision;
  audience: ConsentAudience;
}): Promise<SavedAnswer | null> {
  const { meetingId, userId, decision, audience } = input;
  const declined = decision === RecordingConsentDecision.DECLINED;
  return prisma.$transaction(async (tx) => {
    await lockRecordingRoom(tx, meetingId);
    const { recordingConsents, ...room } = await tx.meeting.findUniqueOrThrow({
      where: { id: meetingId },
      select: answerRoomSelect(userId),
    });
    if (audience === "LEARNER") {
      const decidedAt = discardDecidedAt(room, recordingConsents.at(0));
      if (decidedAt && !declined) return null;
      if (
        declined &&
        room.recordingStartedAt &&
        !room.recordingDiscardDecidedAt
      )
        await tx.meeting.update({
          where: { id: meetingId },
          data: { recordingDiscardDecidedAt: decidedAt ?? new Date() },
        });
    }
    await writeAnswerInTx(tx, meetingId, userId, decision);
    return {
      isRecording: room.isRecording,
      streamCallId: room.streamCallId,
      order:
        declined && room.isRecording
          ? await orderRecordingInTx(tx, "RECORDING_STOP", meetingId, userId)
          : null,
    };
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
