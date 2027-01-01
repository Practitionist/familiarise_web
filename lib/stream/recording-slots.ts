import { atSessionPrice } from "@/lib/payments/billing/paid-by-member";
import { seatJoinedAt, type SeatTimes } from "@/lib/booking/seat-session";

import {
  RecordingStatus,
  RecordingStorageType,
  type Prisma,
  type RecordingRemovalReason,
} from "@prisma/client";

import prisma from "@/lib/prisma";
import { governingBooking, withParentPlan } from "@/lib/booking/extra-sessions";
import { paidParticipant } from "@/lib/booking/participants";
import { mayHostSession } from "@/lib/enterprise/membership-guards";
import { resolveRoomEndsAt } from "@/lib/meetings/duration-cap";
import { isFullyRefundedPurchase } from "@/lib/payments/utils/refund-balance";
import { noAutoRefundMarkerWhere } from "@/lib/payments/webhooks/auto-refund-marker";
import {
  recordingRetentionLabels,
  type RecordingRetentionLabel,
} from "@/lib/stream/recording-retention";
import {
  DEAD_SESSION,
  holdsRecordingSeat,
  SEAT_CONFIRMED,
  slotHiddenFrom,
  slotSession,
} from "@/lib/stream/recording-seat";
import { RECORDING_OVERDUE_MS } from "@/lib/stream/recording-utils";

/**
 * The one rule for which recordings a viewer sees on a booking and may play:
 * their own run or batch by session (`ordinal`), several recordings of a
 * session as parts; else the run the host pinned as a source, at the same
 * ordinal, even before the viewer's own session; else, for a learner whose own
 * session ended with nothing playable, a catch-up from the most recent other
 * run of the same plan (classes always, webinars when the plan shares
 * recordings). The list and playback both call it.
 */

export const PLAYABLE: ReadonlySet<RecordingStatus> = new Set([
  RecordingStatus.READY,
  RecordingStatus.TRANSFERRING,
  RecordingStatus.AVAILABLE,
]);
const ENDED_SESSION = new Set(["COMPLETED", "UNVERIFIED", "VOIDED"]);

export type SlotState =
  | "recorded"
  | "shared"
  | "catch_up"
  | "upcoming"
  | "preparing"
  | "not_recorded"
  | "declined"
  | "removed"
  | "expired"
  | "before_you_joined"
  | "cancelled";

export type SlotMissingReason = Extract<
  SlotState,
  "not_recorded" | "declined" | "removed" | "expired"
>;

export type RetentionLabelDTO =
  { kind: "DATE"; until: string } | { kind: "WHILE_ACTIVE" };

export interface SlotPart {
  recordingId: string;
  title: string;
  partNo: number;
  partCount: number;
  recordedAt: string;
  durationInMinutes: number;
  makeUp: boolean;
  keptUntil: RetentionLabelDTO | null;
  /** Hosts only: the part is on the host's own run, so the manage sheet opens on it. */
  manageable: boolean;
}

export interface RemovedPart {
  partNo: number;
  partCount: number;
  title: string;
  removedAt: string | null;
  removedBy: RemovedBy | null;
}

export interface RecordingSlot {
  /** The stored session number: links, sharing and uploads go by it. */
  ordinal: number;
  /** The number people see; null for a mentorship session its schedule no longer lists. */
  number: number | null;
  title: string;
  startsAt: string;
  state: SlotState;
  /** Why the viewer's own session has nothing to play (set with catch_up too). */
  missingReason: SlotMissingReason | null;
  /** When the session's recording was removed, and by whom. */
  removedAt: string | null;
  removedBy: RemovedBy | null;
  /** Every distinct remover of the session's recordings, first remover first. */
  removers: RemovedBy[];
  source:
    | { kind: "own" }
    | {
        kind: "catch_up" | "shared";
        batchLabel: string;
        /** When the source session was recorded, not when its batch began. */
        recordedAt: string;
      }
    | null;
  /** 1:1 only: the name of whoever declined recording, when known. */
  declinedBy: string | null;
  parts: SlotPart[];
  /** Removed parts of a session that still has others, numbered with them. */
  removedParts: RemovedPart[];
}

export type RemovedBy = "expert" | "support" | "org";

/** Removals that read "Removed" rather than expired or not recorded. */
const REMOVED_BY: Partial<Record<RecordingRemovalReason, RemovedBy>> = {
  EXPERT_DELETED: "expert",
  SUPPORT_ACTION: "support",
  ORG_ACTION: "org",
};
const removedByOf = (reason: RecordingRemovalReason | null) =>
  reason ? (REMOVED_BY[reason] ?? null) : null;

export type RecordingViewerRole = "host" | "learner";

export interface RecordingBookingView {
  appointmentId: string;
  kind: string;
  title: string;
  batchLabel: string | null;
  viewerRole: RecordingViewerRole;
  /** Who may watch: the booking's two parties, a run's attendees or a batch's members. */
  audience: "one_to_one" | "run" | "batch";
  /** Webinars: whether other runs' attendees may catch up from these recordings. */
  sharedAcrossRuns: boolean | null;
  /** The booking's Class or Webinar row, which carries the pinned recording source; an extra session has none. */
  instanceId: string | null;
  /** The booking whose page lists this one: an extra session's class or mentorship, else the booking itself. */
  pageAppointmentId: string;
  /** The plan owner, and the learner on a 1:1 booking. */
  expertName: string | null;
  learnerName: string | null;
  /** The organisation that owns a group plan, named when it removed a recording. */
  organizationName: string | null;
  slots: RecordingSlot[];
}

const recordingSelect = {
  id: true,
  title: true,
  status: true,
  durationInMinutes: true,
  recordedAt: true,
  removedAt: true,
  removalReason: true,
} satisfies Prisma.RecordingSelect;

const sessionSelect = {
  id: true,
  ordinal: true,
  startsAt: true,
  endsAt: true,
  completionStatus: true,
  voidedAt: true,
  expertProfileId: true,
  meeting: {
    select: {
      recordingStartedAt: true,
      endedAt: true,
      extendedSeconds: true,
      recordings: {
        select: recordingSelect,
        orderBy: [{ recordedAt: "asc" }, { id: "asc" }],
      },
      recordingConsents: {
        // A decline explains a missing recording in a 1:1 only; a group's may number hundreds.
        where: {
          decision: "DECLINED",
          meeting: {
            occurrence: {
              appointment: {
                webinarId: null,
                classId: null,
                NOT: { extraOf: { is: { classId: { not: null } } } },
              },
            },
          },
        },
        orderBy: [{ createdAt: "asc" }, { id: "asc" }],
        select: { id: true, userId: true },
      },
    },
  },
} satisfies Prisma.AppointmentOccurrenceSelect;

export type SessionRow = Prisma.AppointmentOccurrenceGetPayload<{
  select: typeof sessionSelect;
}>;
type RecordingRow = Prisma.RecordingGetPayload<{
  select: typeof recordingSelect;
}>;

const presenters = {
  where: { status: "ACCEPTED" as const, tier: "PRESENTER" as const },
  select: { expertProfileId: true },
} as const;

/** The two kinds of booking that may have extra sessions. */
const soldSelect = {
  mentorship: {
    select: {
      requestedById: true,
      schedulingPeriodStartsAt: true,
      mentorshipPlan: {
        select: {
          title: true,
          expertProfileId: true,
          mentorshipContents: { select: { order: true, title: true } },
        },
      },
    },
  },
  class: {
    select: {
      id: true,
      schedulingPeriodStartsAt: true,
      sharedRecordingsFromId: true,
      classPlan: {
        select: {
          id: true,
          title: true,
          lateJoinersGetPastRecordings: true,
          expertProfileId: true,
          organizationId: true,
          collaborators: presenters,
          classContents: { select: { order: true, title: true } },
        },
      },
    },
  },
} satisfies Prisma.AppointmentSelect;

/** Parties are compared by profile id, so the read stops at the plan. */
const bookingSelect = {
  id: true,
  appointmentType: true,
  consultation: {
    select: {
      requestedById: true,
      consultationPlan: { select: { title: true, expertProfileId: true } },
    },
  },
  trial: {
    select: {
      learnerProfileId: true,
      expertProfileId: true,
      mentorshipPlan: { select: { title: true } },
    },
  },
  webinar: {
    select: {
      id: true,
      sharedRecordingsFromId: true,
      webinarPlan: {
        select: {
          id: true,
          title: true,
          shareRecordingsWithAllAttendees: true,
          expertProfileId: true,
          organizationId: true,
          collaborators: presenters,
        },
      },
    },
  },
  ...soldSelect,
  // An extra session is hosted, attended and titled by the class or mentorship it follows.
  extraOf: { select: { id: true, ...soldSelect } },
} satisfies Prisma.AppointmentSelect;

type StoredBooking = Prisma.AppointmentGetPayload<{
  select: typeof bookingSelect;
}>;
/** A booking with its plan; an extra session carries its parent's (`withParentPlan`) and still names the parent. */
export type BookingRow = Omit<StoredBooking, "extraOf"> &
  Partial<Pick<StoredBooking, "extraOf">>;

export interface GroupPlan {
  kind: "WEBINAR" | "CLASS";
  planId: string;
  /** Catch-up across runs is allowed for this plan. */
  sharesAcrossRuns: boolean;
  lateJoinersGetPastRecordings: boolean;
  /** The Class or Webinar the host pinned as this run's recording source. */
  sharedFromId: string | null;
}

function groupPlanOf(row: BookingRow): GroupPlan | null {
  if (row.webinar) {
    return {
      kind: "WEBINAR",
      planId: row.webinar.webinarPlan.id,
      sharesAcrossRuns: row.webinar.webinarPlan.shareRecordingsWithAllAttendees,
      lateJoinersGetPastRecordings: true,
      sharedFromId: row.webinar.sharedRecordingsFromId,
    };
  }
  if (row.class) {
    // An extra belongs to its own batch: its number says nothing about another batch's session.
    const extra = Boolean(row.extraOf);
    return {
      kind: "CLASS",
      planId: row.class.classPlan.id,
      sharesAcrossRuns: !extra,
      lateJoinersGetPastRecordings:
        row.class.classPlan.lateJoinersGetPastRecordings,
      sharedFromId: extra ? null : row.class.sharedRecordingsFromId,
    };
  }
  return null;
}

/** What kind of booking its recordings are listed as: an extra session's is its class's or mentorship's. */
export function bookingKind(row: BookingRow): string {
  if (!row.extraOf) return row.appointmentType;
  return row.class ? "CLASS" : "MENTORSHIP";
}

function titleOf(row: BookingRow): string {
  return (
    row.consultation?.consultationPlan.title ??
    row.mentorship?.mentorshipPlan.title ??
    row.trial?.mentorshipPlan.title ??
    row.webinar?.webinarPlan.title ??
    row.class?.classPlan.title ??
    "Session"
  );
}

/** The booking's host-side expert profiles: owner and accepted presenters. */
function hostProfileIds(row: BookingRow): string[] {
  const plan = row.webinar?.webinarPlan ?? row.class?.classPlan;
  return [
    row.consultation?.consultationPlan.expertProfileId,
    row.mentorship?.mentorshipPlan.expertProfileId,
    row.trial?.expertProfileId,
    plan?.expertProfileId,
    ...(plan?.collaborators ?? []).map((c) => c.expertProfileId),
  ].filter((id): id is string => Boolean(id));
}

/** The plan owner's expert profile. */
function ownerProfileId(row: BookingRow): string | null {
  return (
    row.consultation?.consultationPlan.expertProfileId ??
    row.mentorship?.mentorshipPlan.expertProfileId ??
    row.trial?.expertProfileId ??
    row.webinar?.webinarPlan.expertProfileId ??
    row.class?.classPlan.expertProfileId ??
    null
  );
}

/** The booking's 1:1 learner profile, if any. */
export function bookingLearnerProfileId(row: BookingRow): string | null {
  return (
    row.consultation?.requestedById ??
    row.mentorship?.requestedById ??
    row.trial?.learnerProfileId ??
    null
  );
}

/** Runs `holdsRecordingSeat` may admit the viewer to: a seat the room admits, or a payment it may still count. */
function entitledSeatWhere(userId: string): Prisma.AppointmentWhereInput {
  return {
    OR: [
      {
        participants: {
          some: { ...paidParticipant(userId), role: "LEARNER" },
        },
      },
      {
        payments: {
          some: {
            userId,
            paymentStatus: "SUCCEEDED",
            deletedAt: null,
            ...noAutoRefundMarkerWhere,
          },
        },
      },
    ],
  };
}

export interface RecordingViewer {
  role: RecordingViewerRole;
  booking: BookingRow;
  groupPlan: GroupPlan | null;
}

/** The viewer's profiles, which parties are matched on. */
export interface RecordingIdentity {
  expertProfileId: string | null;
  learnerProfileId: string | null;
}

/**
 * The caller's side of a booking, or null when they are neither host nor
 * entitled learner. `paymentRevoked` (every bought payment of the viewer's fully
 * refunded) removes a 1:1 or group learner's playback whatever the seat says.
 */
export function recordingViewerOf(
  booking: BookingRow,
  identity: RecordingIdentity,
  holdsSeat: boolean,
  paymentRevoked = false,
): RecordingViewer | null {
  const groupPlan = groupPlanOf(booking);
  const { expertProfileId, learnerProfileId } = identity;
  if (expertProfileId && hostProfileIds(booking).includes(expertProfileId)) {
    return { role: "host", booking, groupPlan };
  }
  const oneToOneLearner =
    learnerProfileId !== null &&
    bookingLearnerProfileId(booking) === learnerProfileId;
  if (oneToOneLearner) {
    return paymentRevoked ? null : { role: "learner", booking, groupPlan };
  }
  if (groupPlan && holdsSeat && !paymentRevoked) {
    return { role: "learner", booking, groupPlan };
  }
  return null;
}

/**
 * The number each stored one is shown as. A mentorship's schedule counts its
 * live sessions by date, and a move keeps the stored number, so its recordings
 * count the same way; every other booking shows the stored number.
 */
function shownNumbers(
  booking: BookingRow,
  sessions: readonly SessionRow[],
): (ordinal: number) => number | null {
  if (!booking.mentorship || booking.extraOf) return (ordinal) => ordinal;
  const live = sessions
    .filter((s) => !DEAD_SESSION.has(s.completionStatus))
    .sort((a, b) => a.startsAt.getTime() - b.startsAt.getTime());
  const byOrdinal = new Map(live.map((s, i) => [s.ordinal, i + 1]));
  return (ordinal) => byOrdinal.get(ordinal) ?? null;
}

function slotTitle(booking: BookingRow, number: number | null): string {
  if (number === null) return "Earlier session";
  if (booking.extraOf) return `Extra ${number}`;
  const contents =
    booking.class?.classPlan.classContents ??
    booking.mentorship?.mentorshipPlan.mentorshipContents ??
    [];
  return contents.find((c) => c.order === number)?.title ?? `Session ${number}`;
}

const dayLabel = new Intl.DateTimeFormat("en-GB", {
  day: "numeric",
  month: "short",
  timeZone: "Asia/Kolkata",
});

/** "the batch that started 3 Oct" for a class, "the run that started 3 Oct" for a webinar. */
export function batchLabelFor(
  startsAt: Date | null,
  kind: GroupPlan["kind"],
): string | null {
  const unit = kind === "CLASS" ? "batch" : "run";
  return startsAt
    ? `the ${unit} that started ${dayLabel.format(startsAt)}`
    : null;
}

/** When the room closed; until an end is stored, its booked end with any extension, which also covers a missed end event. */
function roomEnd({ endsAt, meeting }: SessionRow): Date {
  return (
    meeting?.endedAt ?? resolveRoomEndsAt(endsAt, meeting?.extendedSeconds ?? 0)
  );
}

function sessionEnded(session: SessionRow, now: Date): boolean {
  if (DEAD_SESSION.has(session.completionStatus)) return true;
  if (ENDED_SESSION.has(session.completionStatus)) return true;
  return roomEnd(session) < now;
}

/** A room that recorded and has no row yet: Stream has reported neither the file nor a failure, and it is not overdue. */
function fileAwaited(session: SessionRow, now: Date): boolean {
  const { meeting } = session;
  if (!meeting?.recordingStartedAt || meeting.recordings.length > 0) {
    return false;
  }
  return now.getTime() < roomEnd(session).getTime() + RECORDING_OVERDUE_MS;
}

function playableParts(
  sessions: SessionRow[],
): { recording: RecordingRow; makeUp: boolean }[] {
  const ordered = [...sessions].sort(
    (a, b) => a.startsAt.getTime() - b.startsAt.getTime(),
  );
  const hasVoided = ordered.some((s) => s.voidedAt !== null);
  return ordered.flatMap((session) =>
    (session.meeting?.recordings ?? [])
      .filter((r) => PLAYABLE.has(r.status))
      .sort((a, b) => a.recordedAt.getTime() - b.recordedAt.getTime())
      .map((recording) => ({
        recording,
        makeUp: hasVoided && session.voidedAt === null,
      })),
  );
}

/** Part numbers over the session's playable and removed recordings, in recording order. */
function partNumbers(recordings: RecordingRow[]): Map<string, number> {
  const ordered = [...recordings].sort(
    (a, b) =>
      a.recordedAt.getTime() - b.recordedAt.getTime() || (a.id < b.id ? -1 : 1),
  );
  return new Map(ordered.map((r, index) => [r.id, index + 1]));
}

function toParts(
  parts: { recording: RecordingRow; makeUp: boolean }[],
  labels: Map<string, RecordingRetentionLabel>,
  host: boolean,
  removed: RecordingRow[] = [],
): SlotPart[] {
  const numbers = partNumbers([...parts.map((p) => p.recording), ...removed]);
  return parts.map(({ recording, makeUp }, index) => {
    const label = labels.get(recording.id);
    return {
      recordingId: recording.id,
      title: recording.title,
      partNo: numbers.get(recording.id) ?? index + 1,
      partCount: parts.length + removed.length,
      recordedAt: recording.recordedAt.toISOString(),
      durationInMinutes: recording.durationInMinutes,
      makeUp,
      keptUntil: label
        ? label.kind === "DATE"
          ? { kind: "DATE", until: label.until.toISOString() }
          : label
        : null,
      manageable: host,
    };
  });
}

/** A removed recording reads "Removed" until the date it would have been deleted anyway. */
function tombstoneVisible(
  label: RecordingRetentionLabel | undefined,
  now: Date,
): boolean {
  return label?.kind !== "DATE" || label.until.getTime() > now.getTime();
}

interface MissingSlot {
  reason: SlotMissingReason;
  removedAt: Date | null;
  removedBy: RemovedBy | null;
  removers: RemovedBy[];
  declinedByUserId: string | null;
}

function missingReasonOf(
  sessions: SessionRow[],
  now: Date,
  oneToOne: boolean,
  removedLabels: Map<string, RecordingRetentionLabel>,
): MissingSlot {
  const recordings = sessions.flatMap((s) => s.meeting?.recordings ?? []);
  const deleted = recordings.filter(
    (r) => removedByOf(r.removalReason) !== null,
  );
  const removed = deleted.find((r) =>
    tombstoneVisible(removedLabels.get(r.id), now),
  );
  if (removed) {
    return {
      reason: "removed",
      removedAt: removed.removedAt,
      removedBy: removedByOf(removed.removalReason),
      removers: [
        ...new Set(
          deleted
            .filter((r) => tombstoneVisible(removedLabels.get(r.id), now))
            .flatMap((r) => removedByOf(r.removalReason) ?? []),
        ),
      ],
      declinedByUserId: null,
    };
  }
  // Only 1:1 sessions discard a recording when someone declines.
  const decliner = oneToOne
    ? sessions.flatMap((s) => s.meeting?.recordingConsents ?? [])[0]
    : undefined;
  if (decliner || recordings.some((r) => r.removalReason === "DECLINED")) {
    return {
      reason: "declined",
      removedAt: null,
      removedBy: null,
      removers: [],
      declinedByUserId: decliner?.userId ?? null,
    };
  }
  // A session that was recorded never reads "Not recorded".
  const expired = recordings.some(
    (r) =>
      r.status === RecordingStatus.EXPIRED ||
      r.removalReason === ("RETENTION" satisfies RecordingRemovalReason) ||
      r.removalReason === "COPY_LAPSED",
  );
  if (expired || deleted.length > 0) {
    return {
      reason: "expired",
      removedAt: null,
      removedBy: null,
      removers: [],
      declinedByUserId: null,
    };
  }
  return {
    reason: "not_recorded",
    removedAt: null,
    removedBy: null,
    removers: [],
    declinedByUserId: null,
  };
}

/** Another run of the plan that fills a slot: a catch-up or the pinned source. */
export interface RunSource {
  appointmentId: string;
  batchLabel: string;
  startsAt: Date;
  /** The source session's first playable recording. */
  recordedAt: Date;
  sessions: SessionRow[];
}

const runRowSelect = {
  ...sessionSelect,
  appointmentId: true,
  appointment: {
    select: {
      webinar: { select: { id: true, webinarPlanId: true } },
      class: {
        select: { id: true, classPlanId: true, schedulingPeriodStartsAt: true },
      },
      occurrences: {
        where: { deletedAt: null },
        orderBy: { startsAt: "asc" },
        take: 1,
        select: { startsAt: true },
      },
    },
  },
} satisfies Prisma.AppointmentOccurrenceSelect;

/** A session of another run of the plan, with the run's plan and start. */
export type RunRow = Prisma.AppointmentOccurrenceGetPayload<{
  select: typeof runRowSelect;
}>;

function samePlanWhere(groupPlan: GroupPlan): Prisma.AppointmentWhereInput {
  return groupPlan.kind === "WEBINAR"
    ? { webinar: { webinarPlanId: groupPlan.planId } }
    : { class: { classPlanId: groupPlan.planId } };
}

/**
 * For each ordinal, the most recently ended same-ordinal session on another
 * run of the plan that has something playable; ties break on the run's id.
 * `rows` must be ordered by `endsAt` desc, then `appointmentId` asc.
 */
export function pickCatchUpSources(
  groupPlan: GroupPlan,
  ownAppointmentId: string,
  ordinals: number[],
  rows: RunRow[],
): Map<number, RunSource> {
  const sources = new Map<number, RunSource>();
  if (ordinals.length === 0 || !groupPlan.sharesAcrossRuns) return sources;
  const wanted = new Set(ordinals);
  for (const row of rows) {
    const planId =
      groupPlan.kind === "WEBINAR"
        ? row.appointment.webinar?.webinarPlanId
        : row.appointment.class?.classPlanId;
    if (planId !== groupPlan.planId || row.appointmentId === ownAppointmentId)
      continue;
    if (!wanted.has(row.ordinal) || sources.has(row.ordinal)) continue;
    sources.set(row.ordinal, runSource(groupPlan, [row]));
  }
  return sources;
}

function runSource(groupPlan: GroupPlan, rows: RunRow[]): RunSource {
  const first = rows[0]!;
  const startedAt =
    first.appointment.class?.schedulingPeriodStartsAt ??
    first.appointment.occurrences[0]?.startsAt ??
    first.startsAt;
  return {
    appointmentId: first.appointmentId,
    batchLabel:
      batchLabelFor(startedAt, groupPlan.kind) ??
      (groupPlan.kind === "CLASS" ? "another batch" : "another run"),
    startsAt: startedAt,
    recordedAt: playableParts(rows)[0]?.recording.recordedAt ?? first.startsAt,
    sessions: rows,
  };
}

/** Only a recording copied to our own storage is shared; a pin never reads Stream's copy. */
const SHAREABLE = {
  status: RecordingStatus.AVAILABLE,
  storageType: RecordingStorageType.PLATFORM,
} satisfies Prisma.RecordingWhereInput;

/**
 * For each wanted ordinal, the pinned run's sessions of that ordinal with their
 * available recordings, when it has one. Only the directly pinned run counts:
 * its own pin is never followed.
 */
export function pickSharedSources(
  groupPlan: GroupPlan,
  ordinals: number[],
  rows: RunRow[],
): Map<number, RunSource> {
  const sources = new Map<number, RunSource>();
  const pinned = groupPlan.sharedFromId;
  if (!pinned || ordinals.length === 0) return sources;
  const wanted = new Set(ordinals);
  const byOrdinal = new Map<number, RunRow[]>();
  for (const row of rows) {
    const { webinar, class: klass } = row.appointment;
    const run =
      groupPlan.kind === "WEBINAR"
        ? { id: webinar?.id, planId: webinar?.webinarPlanId }
        : { id: klass?.id, planId: klass?.classPlanId };
    if (run.id !== pinned || run.planId !== groupPlan.planId) continue;
    if (!wanted.has(row.ordinal)) continue;
    const available = {
      ...row,
      meeting: row.meeting && {
        ...row.meeting,
        recordings: row.meeting.recordings.filter(
          (r) => r.status === SHAREABLE.status,
        ),
      },
    };
    byOrdinal.set(row.ordinal, [
      ...(byOrdinal.get(row.ordinal) ?? []),
      available,
    ]);
  }
  for (const [ordinal, sessions] of byOrdinal) {
    const ordered = [...sessions].sort(
      (a, b) => a.startsAt.getTime() - b.startsAt.getTime(),
    );
    if (playableParts(ordered).length === 0) continue;
    sources.set(ordinal, runSource(groupPlan, ordered));
  }
  return sources;
}

function hidesEarlierSessions(viewer: RecordingViewer): boolean {
  return (
    viewer.role === "learner" &&
    viewer.groupPlan?.kind === "CLASS" &&
    !viewer.groupPlan.lateJoinersGetPastRecordings
  );
}

interface Draft {
  ordinal: number;
  rep: SessionRow;
  parts: { recording: RecordingRow; makeUp: boolean }[];
  /** Removed recordings shown beside the remaining parts. */
  removed: RecordingRow[];
  state: SlotState;
  missing: MissingSlot | null;
}

function draftSlots(
  viewer: RecordingViewer,
  sessions: SessionRow[],
  floor: Date | null,
  labels: Map<string, RecordingRetentionLabel>,
  now: Date,
): Draft[] {
  const byOrdinal = new Map<number, SessionRow[]>();
  for (const session of sessions) {
    const list = byOrdinal.get(session.ordinal) ?? [];
    list.push(session);
    byOrdinal.set(session.ordinal, list);
  }
  const isLearner = viewer.role === "learner";
  return [...byOrdinal.entries()].map(([ordinal, slotSessions]) => {
    const rep = slotSession(slotSessions)!;
    const parts = playableParts(slotSessions);
    if (isLearner && floor !== null && slotHiddenFrom(rep, floor)) {
      return {
        ordinal,
        rep,
        parts: [],
        removed: [],
        state: "before_you_joined",
        missing: null,
      };
    }
    if (parts.length > 0) {
      const removed = slotSessions
        .flatMap((s) => s.meeting?.recordings ?? [])
        .filter(
          (r) =>
            removedByOf(r.removalReason) !== null &&
            tombstoneVisible(labels.get(r.id), now),
        );
      return { ordinal, rep, parts, removed, state: "recorded", missing: null };
    }
    if (!sessionEnded(rep, now)) {
      return {
        ordinal,
        rep,
        parts,
        removed: [],
        state: "upcoming",
        missing: null,
      };
    }
    const missing = missingReasonOf(
      slotSessions,
      now,
      !viewer.groupPlan,
      labels,
    );
    if (
      missing.reason === "not_recorded" &&
      slotSessions.some((s) => fileAwaited(s, now))
    ) {
      return {
        ordinal,
        rep,
        parts,
        removed: [],
        state: "preparing",
        missing: null,
      };
    }
    return {
      ordinal,
      rep,
      parts,
      removed: [],
      state: missing.reason,
      missing,
    };
  });
}

/** The ordinals a learner's own run ended with nothing playable, so may fill from another run. */
export function catchUpOrdinals(
  viewer: RecordingViewer,
  sessions: SessionRow[],
  floor: Date | null,
  now: Date,
): number[] {
  if (viewer.role !== "learner" || !viewer.groupPlan?.sharesAcrossRuns) {
    return [];
  }
  return draftSlots(viewer, sessions, floor, new Map(), now)
    .filter((d) => d.missing !== null)
    .map((d) => d.ordinal);
}

/**
 * The ordinals the pinned run may fill: every session with nothing playable of
 * its own, held or not, except one a late joiner's floor hides.
 */
export function sharedOrdinals(
  viewer: RecordingViewer,
  sessions: SessionRow[],
  floor: Date | null,
  now: Date,
): number[] {
  if (!viewer.groupPlan?.sharedFromId) return [];
  return draftSlots(viewer, sessions, floor, new Map(), now)
    .filter((d) => d.parts.length === 0 && d.state !== "before_you_joined")
    .map((d) => d.ordinal);
}

/** Everything the slot rule reads beyond the booking, preloaded by the caller. */
export interface SlotInputs {
  /** The booking's live occurrences, by ordinal then start. */
  sessions: SessionRow[];
  floor: Date | null;
  sources: Map<number, RunSource>;
  /** The pinned run's sessions by ordinal, from `pickSharedSources`. */
  shared?: Map<number, RunSource>;
  /** Retention labels for own, shared and catch-up parts. */
  labels: Map<string, RecordingRetentionLabel>;
  /** User id to display name: the parties and anyone who declined recording. */
  names?: ReadonlyMap<string, string>;
  /** The plan owner and the 1:1 learner, as user ids. */
  parties?: { expert: string | null; learner: string | null };
  organizationName?: string | null;
  /** A 1:1 whose learner or expert was erased: a file still to come is discarded, so none is awaited. */
  discardsNewFiles?: boolean;
}

/** What a slot filled from no other run says. */
function ownState(draft: Draft, discardsNewFiles: boolean): SlotState {
  if (draft.state === "preparing" && discardsNewFiles) return "not_recorded";
  // Every session of this ordinal was cancelled or moved and nothing was recorded.
  return draft.state === "not_recorded" &&
    DEAD_SESSION.has(draft.rep.completionStatus)
    ? "cancelled"
    : draft.state;
}

/** The booking's recordings grouped into the viewer's session slots. */
export function buildRecordingView(
  viewer: RecordingViewer,
  {
    sessions,
    floor,
    sources,
    shared = new Map(),
    labels,
    names,
    parties,
    organizationName = null,
    discardsNewFiles = false,
  }: SlotInputs,
  now: Date,
): RecordingBookingView {
  const { booking } = viewer;
  const nameOf = (userId: string | null | undefined) =>
    userId ? (names?.get(userId) ?? null) : null;
  const numberOf = shownNumbers(booking, sessions);
  const slots: RecordingSlot[] = draftSlots(
    viewer,
    sessions,
    floor,
    labels,
    now,
  ).map((d) => {
    const source = d.missing ? sources.get(d.ordinal) : undefined;
    const number = numberOf(d.ordinal);
    const base = {
      ordinal: d.ordinal,
      number,
      title: slotTitle(booking, number),
      startsAt: d.rep.startsAt.toISOString(),
      missingReason: d.missing?.reason ?? null,
      removedAt: d.missing?.removedAt?.toISOString() ?? null,
      removedBy: d.missing?.removedBy ?? null,
      removers: d.missing?.removers ?? [],
      declinedBy: nameOf(d.missing?.declinedByUserId),
    };
    const pinned =
      d.parts.length === 0 && d.state !== "before_you_joined"
        ? shared.get(d.ordinal)
        : undefined;
    if (pinned) {
      return {
        ...base,
        state: "shared",
        source: {
          kind: "shared",
          batchLabel: pinned.batchLabel,
          recordedAt: pinned.recordedAt.toISOString(),
        },
        parts: toParts(playableParts(pinned.sessions), labels, false),
        removedParts: [],
      };
    }
    if (source && viewer.role === "learner") {
      return {
        ...base,
        state: "catch_up",
        source: {
          kind: "catch_up",
          batchLabel: source.batchLabel,
          recordedAt: source.recordedAt.toISOString(),
        },
        parts: toParts(playableParts(source.sessions), labels, false),
        removedParts: [],
      };
    }
    const numbers = partNumbers([
      ...d.parts.map((p) => p.recording),
      ...d.removed,
    ]);
    return {
      ...base,
      state: ownState(d, discardsNewFiles),
      source: d.parts.length > 0 ? { kind: "own" } : null,
      parts: toParts(d.parts, labels, viewer.role === "host", d.removed),
      removedParts: d.removed.map((r) => ({
        partNo: numbers.get(r.id) ?? 0,
        partCount: d.parts.length + d.removed.length,
        title: r.title,
        removedAt: r.removedAt?.toISOString() ?? null,
        removedBy: removedByOf(r.removalReason),
      })),
    };
  });

  return {
    appointmentId: booking.id,
    kind: bookingKind(booking),
    title: titleOf(booking),
    batchLabel: booking.class
      ? batchLabelFor(
          booking.class.schedulingPeriodStartsAt ??
            (booking.extraOf ? null : (sessions[0]?.startsAt ?? null)),
          "CLASS",
        )
      : null,
    viewerRole: viewer.role,
    audience:
      viewer.groupPlan?.kind === "WEBINAR"
        ? "run"
        : viewer.groupPlan?.kind === "CLASS"
          ? "batch"
          : "one_to_one",
    sharedAcrossRuns:
      viewer.groupPlan?.kind === "WEBINAR"
        ? viewer.groupPlan.sharesAcrossRuns
        : null,
    instanceId: booking.extraOf
      ? null
      : (booking.class?.id ?? booking.webinar?.id ?? null),
    pageAppointmentId: booking.extraOf?.id ?? booking.id,
    expertName: nameOf(parties?.expert),
    learnerName: nameOf(parties?.learner),
    organizationName,
    slots,
  };
}

/** What decides a viewer's seat on a booking. */
function seatSelect(userId: string) {
  return {
    // The seat: whether the room's own rule admits it, and whether a capture of the viewer's ever confirmed it.
    _count: {
      select: {
        statusHistory: { where: { ...SEAT_CONFIRMED, actorUserId: userId } },
        participants: {
          where: { ...paidParticipant(userId), role: "LEARNER" as const },
        },
      },
    },
    // One seat per booking and user; it decides entitlement and the late-join floor.
    participants: {
      where: { userId, role: "LEARNER" as const },
      select: {
        status: true,
        paymentId: true,
        createdAt: true,
        holdStartedAt: true,
        payment: { select: { createdAt: true } },
      },
    },
    payments: {
      where: { userId, paymentStatus: "SUCCEEDED" as const, deletedAt: null },
      select: {
        id: true,
        description: true,
        amountPaise: true,
        paymentIntent: true,
        refunds: {
          select: { amountPaise: true, status: true, metadata: true },
        },
      },
    },
  } satisfies Prisma.AppointmentSelect;
}

function viewerBookingSelect(userId: string) {
  return {
    ...bookingSelect,
    ...seatSelect(userId),
    // The seat that counts for an extra is the one on its class or mentorship, never the copy on the extra.
    extraOf: {
      select: { ...bookingSelect.extraOf.select, ...seatSelect(userId) },
    },
    occurrences: {
      where: { deletedAt: null },
      orderBy: [{ ordinal: "asc" as const }, { startsAt: "asc" as const }],
      select: sessionSelect,
    },
  } satisfies Prisma.AppointmentSelect;
}

/**
 * A copy of a select without the relations at `paths`: Prisma sends each
 * relation as its own round trip even when no row needs it. Dropped ones read as undefined.
 */
function withoutRelations<S extends object>(
  select: S,
  paths: readonly (readonly string[])[],
): S {
  const copy = structuredClone(select);
  for (const path of paths) {
    let node: unknown = copy;
    for (const key of path.slice(0, -1)) {
      node =
        node !== null && typeof node === "object"
          ? Reflect.get(node, key)
          : undefined;
    }
    if (node !== null && typeof node === "object") {
      Reflect.deleteProperty(node, path.at(-1) ?? "");
    }
  }
  return copy;
}

const KIND_RELATION = {
  CONSULTATION: "consultation",
  MENTORSHIP: "mentorship",
  TRIAL: "trial",
  WEBINAR: "webinar",
  CLASS: "class",
  EXTRA_SESSION: "extraOf",
} as const;

/** Relations no booking on the page or this viewer can use. */
function unusedRelations(
  kinds: ReadonlySet<string>,
  canHost: boolean,
): string[][] {
  const paths: string[][] = Object.entries(KIND_RELATION)
    .filter(([kind]) => !kinds.has(kind))
    .map(([, relation]) => [relation]);
  if (!kinds.has("WEBINAR") && !kinds.has("CLASS")) {
    // A 1:1 has no seat, but its refund revocation still reads the payment rows.
    paths.push(["participants"], ["_count"]);
  }
  if (!canHost) {
    // Co-hosts only matter on the host side.
    paths.push(
      ["webinar", "select", "webinarPlan", "select", "collaborators"],
      ["class", "select", "classPlan", "select", "collaborators"],
      [
        "extraOf",
        "select",
        "class",
        "select",
        "classPlan",
        "select",
        "collaborators",
      ],
    );
  }
  return paths;
}

/**
 * A late joiner's floor: when the seat joined, as every seat-time reader dates it. A learner is never let in
 * without a seat row: a class payment commits with its seat, no seat is deleted, and a capture that finds none is sent back.
 */
function seatFloor(
  seat: (SeatTimes & { payment: { createdAt: Date } | null }) | undefined,
): Date | null {
  return seat ? seatJoinedAt(seat, seat.payment) : null;
}

/** One read for the catch-up candidates of every (plan, ordinal) the page needs. */
async function readCatchUpRows(
  needs: { groupPlan: GroupPlan; ordinals: number[] }[],
  now: Date,
): Promise<RunRow[]> {
  const byPlan = new Map<
    string,
    { groupPlan: GroupPlan; ordinals: Set<number> }
  >();
  for (const { groupPlan, ordinals } of needs) {
    if (ordinals.length === 0) continue;
    const key = `${groupPlan.kind}:${groupPlan.planId}`;
    const entry = byPlan.get(key) ?? { groupPlan, ordinals: new Set() };
    for (const ordinal of ordinals) entry.ordinals.add(ordinal);
    byPlan.set(key, entry);
  }
  if (byPlan.size === 0) return [];
  return prisma.appointmentOccurrence.findMany({
    relationLoadStrategy: "join",
    where: {
      OR: [...byPlan.values()].map(({ groupPlan, ordinals }) => ({
        ordinal: { in: [...ordinals] },
        appointment: { deletedAt: null, ...samePlanWhere(groupPlan) },
      })),
      deletedAt: null,
      completionStatus: { notIn: ["CANCELLED", "RESCHEDULED"] },
      endsAt: { lt: now },
      meeting: {
        recordings: { some: { status: { in: [...PLAYABLE] } } },
      },
    },
    orderBy: [{ endsAt: "desc" }, { appointmentId: "asc" }],
    // Catch-up parts are learner-side and never 1:1: no consents needed.
    select: withoutRelations(runRowSelect, [
      ["meeting", "select", "recordingConsents"],
    ]),
  });
}

/** The pinned runs' sessions the page's bookings may fill from, with only their shareable recordings. */
async function readSharedRows(
  needs: { groupPlan: GroupPlan; ordinals: number[] }[],
): Promise<RunRow[]> {
  const pins = needs.flatMap(({ groupPlan, ordinals }) =>
    groupPlan.sharedFromId && ordinals.length > 0
      ? [
          {
            ordinal: { in: ordinals },
            appointment: {
              deletedAt: null,
              ...(groupPlan.kind === "WEBINAR"
                ? {
                    webinar: {
                      id: groupPlan.sharedFromId,
                      webinarPlanId: groupPlan.planId,
                    },
                  }
                : {
                    class: {
                      id: groupPlan.sharedFromId,
                      classPlanId: groupPlan.planId,
                    },
                  }),
            },
          },
        ]
      : [],
  );
  if (pins.length === 0) return [];
  // Shared parts are learner-side and never 1:1: no consents needed.
  const select = withoutRelations(runRowSelect, [
    ["meeting", "select", "recordingConsents"],
  ]);
  return prisma.appointmentOccurrence.findMany({
    relationLoadStrategy: "join",
    where: { OR: pins, deletedAt: null },
    orderBy: [{ ordinal: "asc" }, { startsAt: "asc" }],
    select: {
      ...select,
      meeting: {
        select: {
          ...select.meeting.select,
          recordings: { ...select.meeting.select.recordings, where: SHAREABLE },
        },
      },
    },
  });
}

/** Recordings whose retention label the view shows or needs to decide a tombstone. */
function labelledRecordingIds(
  sessions: SessionRow[],
  ...fills: Map<number, RunSource>[]
): string[] {
  return [
    ...sessions.flatMap((s) =>
      (s.meeting?.recordings ?? [])
        .filter(
          (r) =>
            PLAYABLE.has(r.status) || removedByOf(r.removalReason) !== null,
        )
        .map((r) => r.id),
    ),
    ...fills.flatMap((sources) =>
      [...sources.values()].flatMap((s) =>
        playableParts(s.sessions).map((p) => p.recording.id),
      ),
    ),
  ];
}

async function readIdentity(userId: string): Promise<RecordingIdentity> {
  const user = await prisma.user.findUnique({
    relationLoadStrategy: "join",
    where: { id: userId },
    select: {
      expertProfile: { select: { id: true } },
      learnerProfile: { select: { id: true } },
    },
  });
  return {
    expertProfileId: user?.expertProfile?.id ?? null,
    learnerProfileId: user?.learnerProfile?.id ?? null,
  };
}

interface People {
  names: Map<string, string>;
  /** Users whose account was erased. */
  erased: Set<string>;
  userByProfile: Map<string, string>;
}

/** One read for the names a page shows: plan owners, assigned experts, 1:1 learners and anyone who declined recording. */
async function readPeople(
  bookings: BookingRow[],
  sessions: SessionRow[],
): Promise<People> {
  const declinerIds = sessions.flatMap((s) =>
    (s.meeting?.recordingConsents ?? []).map((c) => c.userId),
  );
  // A session's own expert matters only where someone declined it.
  const experts = [
    ...bookings.flatMap((b) => ownerProfileId(b) ?? []),
    ...sessions.flatMap((s) =>
      s.meeting?.recordingConsents.length ? (s.expertProfileId ?? []) : [],
    ),
  ];
  const learners = bookings.flatMap((b) => bookingLearnerProfileId(b) ?? []);
  const people: People = {
    names: new Map(),
    erased: new Set(),
    userByProfile: new Map(),
  };
  if (experts.length + learners.length + declinerIds.length === 0) {
    return people;
  }
  const users = await prisma.user.findMany({
    relationLoadStrategy: "join",
    where: {
      OR: [
        { id: { in: declinerIds } },
        { expertProfile: { id: { in: experts } } },
        { learnerProfile: { id: { in: learners } } },
      ],
    },
    select: {
      id: true,
      name: true,
      erasedAt: true,
      expertProfile: { select: { id: true } },
      learnerProfile: { select: { id: true } },
    },
  });
  for (const user of users) {
    people.names.set(user.id, user.name);
    if (user.erasedAt) people.erased.add(user.id);
    for (const profile of [user.expertProfile, user.learnerProfile]) {
      if (profile) people.userByProfile.set(profile.id, user.id);
    }
  }
  return people;
}

function planOrgId(booking: BookingRow): string | null {
  return (
    booking.webinar?.webinarPlan.organizationId ??
    booking.class?.classPlan.organizationId ??
    null
  );
}

/** Names of organisations that removed a recording on the page; usually no read at all. */
async function readOrgRemovers(
  drafts: { viewer: RecordingViewer; sessions: SessionRow[] }[],
): Promise<Map<string, string>> {
  const ids = drafts.flatMap(({ viewer, sessions }) => {
    const orgId = planOrgId(viewer.booking);
    const removedByOrg = sessions.some((s) =>
      (s.meeting?.recordings ?? []).some(
        (r) => r.removalReason === "ORG_ACTION",
      ),
    );
    return orgId && removedByOrg ? [orgId] : [];
  });
  if (ids.length === 0) return new Map();
  const orgs = await prisma.organization.findMany({
    where: { id: { in: ids } },
    select: { id: true, name: true },
  });
  return new Map(orgs.map((o) => [o.id, o.name]));
}

export interface LoadedRecordingView {
  view: RecordingBookingView;
  booking: BookingRow;
  /** The booking's earliest live occurrence. */
  firstStartsAt: Date | null;
}

/**
 * Slot views for every booking the viewer is party to, in a fixed number of
 * reads whatever the count: identity, bookings with sessions, late-join
 * floors, pinned-run sessions (only when a booking has a pin), catch-up
 * candidates and retention labels.
 */
export async function loadRecordingViews(
  appointmentIds: string[],
  userId: string,
  now: Date = new Date(),
  /** The bookings' kinds when the caller already read them. */
  knownKinds?: ReadonlySet<string>,
): Promise<Map<string, LoadedRecordingView>> {
  const loaded = new Map<string, LoadedRecordingView>();
  if (appointmentIds.length === 0) return loaded;
  const identity = await readIdentity(userId);
  const live = { id: { in: appointmentIds }, deletedAt: null };
  const kinds =
    knownKinds ??
    new Set(
      (
        await prisma.appointment.findMany({
          where: live,
          select: { appointmentType: true },
          distinct: ["appointmentType"],
        })
      ).map((k) => k.appointmentType),
    );
  const rows = await prisma.appointment.findMany({
    relationLoadStrategy: "join",
    where: live,
    select: withoutRelations(
      viewerBookingSelect(userId),
      unusedRelations(kinds, identity.expertProfileId !== null),
    ),
  });
  const orders = await atSessionPrice(
    prisma,
    rows.flatMap((row) => governingBooking(row).payments ?? []),
  );
  const drafts = rows.flatMap((row) => {
    const held = governingBooking(row);
    const seat = held.participants?.[0];
    const own = new Set(held.payments?.map((p) => p.id));
    const payments = orders.filter((p) => own.has(p.id));
    const holdsSeat = holdsRecordingSeat(
      seat && {
        ...seat,
        admitted: (held._count?.participants ?? 0) > 0,
        wasConfirmed: (held._count?.statusHistory ?? 0) > 0,
      },
      payments,
    );
    // A learner refunded in full loses playback; a partial refund keeps it.
    const paymentRevoked = isFullyRefundedPurchase(payments);
    const booking: BookingRow = withParentPlan({
      id: row.id,
      appointmentType: row.appointmentType,
      consultation: row.consultation ?? null,
      mentorship: row.mentorship ?? null,
      trial: row.trial ?? null,
      webinar: row.webinar ?? null,
      class: row.class ?? null,
      extraOf: row.extraOf ?? null,
    });
    const viewer = recordingViewerOf(
      booking,
      identity,
      holdsSeat,
      paymentRevoked,
    );
    if (!viewer) return [];
    const sessions = row.occurrences;
    const floor = hidesEarlierSessions(viewer) ? seatFloor(seat) : null;
    return [
      {
        viewer,
        sessions,
        floor,
        pinOrdinals: sharedOrdinals(viewer, sessions, floor, now),
      },
    ];
  });
  const sharedRows = await readSharedRows(
    drafts.flatMap(({ viewer, pinOrdinals }) =>
      viewer.groupPlan
        ? [{ groupPlan: viewer.groupPlan, ordinals: pinOrdinals }]
        : [],
    ),
  );
  const withShared = drafts.map((d) => {
    const shared = d.viewer.groupPlan
      ? pickSharedSources(d.viewer.groupPlan, d.pinOrdinals, sharedRows)
      : new Map<number, RunSource>();
    // A slot the pinned run fills needs no catch-up.
    const ordinals = catchUpOrdinals(d.viewer, d.sessions, d.floor, now).filter(
      (ordinal) => !shared.has(ordinal),
    );
    return { ...d, shared, ordinals };
  });
  const catchUpRows = await readCatchUpRows(
    withShared.flatMap(({ viewer, ordinals }) =>
      viewer.groupPlan ? [{ groupPlan: viewer.groupPlan, ordinals }] : [],
    ),
    now,
  );
  const withSources = withShared.map((d) => ({
    ...d,
    sources: d.viewer.groupPlan
      ? pickCatchUpSources(
          d.viewer.groupPlan,
          d.viewer.booking.id,
          d.ordinals,
          catchUpRows,
        )
      : new Map<number, RunSource>(),
  }));
  const labels = await recordingRetentionLabels(
    withSources.flatMap((d) =>
      labelledRecordingIds(d.sessions, d.sources, d.shared),
    ),
    now,
  );
  const people = await readPeople(
    withSources.map((d) => d.viewer.booking),
    withSources.flatMap((d) => d.sessions),
  );
  const orgNames = await readOrgRemovers(withSources);
  const userOf = (profileId: string | null) =>
    profileId ? (people.userByProfile.get(profileId) ?? null) : null;
  for (const d of withSources) {
    const starts = d.sessions.map((s) => s.startsAt.getTime());
    const parties = {
      expert: userOf(ownerProfileId(d.viewer.booking)),
      learner: userOf(bookingLearnerProfileId(d.viewer.booking)),
    };
    // A host's own no muted only that host, so it never explains a missing recording.
    const sessions = d.sessions.map((s) => {
      if (!s.meeting) return s;
      const hosts = [parties.expert, userOf(s.expertProfileId)];
      const recordingConsents = s.meeting.recordingConsents.filter(
        (c) => !hosts.includes(c.userId),
      );
      return { ...s, meeting: { ...s.meeting, recordingConsents } };
    });
    loaded.set(d.viewer.booking.id, {
      view: buildRecordingView(
        d.viewer,
        {
          ...d,
          sessions,
          labels,
          names: people.names,
          parties,
          discardsNewFiles:
            !d.viewer.groupPlan &&
            [parties.expert, parties.learner].some(
              (id) => id !== null && people.erased.has(id),
            ),
          organizationName:
            orgNames.get(planOrgId(d.viewer.booking) ?? "") ?? null,
        },
        now,
      ),
      booking: d.viewer.booking,
      firstStartsAt: starts.length > 0 ? new Date(Math.min(...starts)) : null,
    });
  }
  return loaded;
}

/** One booking's slot view, or null when the viewer is neither host nor entitled learner. */
export async function loadRecordingView(
  appointmentId: string,
  userId: string,
  now: Date = new Date(),
): Promise<RecordingBookingView | null> {
  const loaded = await loadRecordingViews([appointmentId], userId, now);
  return loaded.get(appointmentId)?.view ?? null;
}

/**
 * Who may rename or delete a booking's recordings, by the session-content
 * rule: its host or an accepted co-host, and, for a group plan an
 * organisation owns, that organisation. On such a plan the expert and a co-host
 * keep it only while they may still host there (`mayHostSession`).
 */
export async function recordingWriteFacts(
  appointmentId: string,
  userId: string,
  sessionHostProfileId: string | null,
): Promise<{ host: boolean; groupPlanOrgId: string | null }> {
  const [identity, stored] = await Promise.all([
    readIdentity(userId),
    prisma.appointment.findFirst({
      where: { id: appointmentId },
      select: bookingSelect,
    }),
  ]);
  if (!stored) return { host: false, groupPlanOrgId: null };
  const booking = withParentPlan(stored);
  const sessionHost =
    identity.expertProfileId !== null &&
    identity.expertProfileId === sessionHostProfileId;
  const planHost = recordingViewerOf(booking, identity, false)?.role === "host";
  const groupPlan = booking.webinar?.webinarPlan ?? booking.class?.classPlan;
  const hosts =
    identity.expertProfileId !== null &&
    (sessionHost || planHost) &&
    (await mayHostSession(prisma, groupPlan, identity.expertProfileId));
  return {
    host: hosts,
    groupPlanOrgId: groupPlan?.organizationId ?? null,
  };
}

export type CatchUpRefusal =
  "FORBIDDEN" | "OWN_RECORDING_AVAILABLE" | "LATE_JOIN_HIDDEN";

/** A recording as the playback rule reads it. */
export interface PlaybackTarget {
  id: string;
  appointmentId: string;
  ordinal: number;
  expired: boolean;
}

export type PlaybackDecision =
  { allowed: true } | { allowed: false; code: CatchUpRefusal };

/**
 * The learner views of the other runs of a recording's plan on which the viewer
 * holds an entitled seat (only runs pinned to the recording's run when the plan
 * does not share across runs); null when the recording's booking is not a group run
 * itself, as an extra session never is.
 */
async function crossRunViews(
  recordingAppointmentId: string,
  userId: string,
  now: Date,
): Promise<RecordingBookingView[] | null> {
  const recordingBooking = await prisma.appointment.findFirst({
    where: { id: recordingAppointmentId },
    select: bookingSelect,
  });
  const groupPlan = recordingBooking ? groupPlanOf(recordingBooking) : null;
  if (!recordingBooking || !groupPlan) return null;
  // Without catch-up, only a run that pinned the recording's own run can list it.
  const pinnedTo = groupPlan.sharesAcrossRuns
    ? {}
    : {
        sharedRecordingsFromId:
          recordingBooking.class?.id ?? recordingBooking.webinar?.id,
      };

  const ownRuns = await prisma.appointment.findMany({
    where: {
      id: { not: recordingAppointmentId },
      deletedAt: null,
      ...(groupPlan.kind === "WEBINAR"
        ? { webinar: { webinarPlanId: groupPlan.planId, ...pinnedTo } }
        : { class: { classPlanId: groupPlan.planId, ...pinnedTo } }),
      ...entitledSeatWhere(userId),
    },
    select: { id: true },
  });
  const views = await loadRecordingViews(
    ownRuns.map((run) => run.id),
    userId,
    now,
  );
  return ownRuns.flatMap((run) => {
    const view = views.get(run.id)?.view;
    return view?.viewerRole === "learner" ? [view] : [];
  });
}

/**
 * Playback's cross-run arm: that run's same session is a catch-up or shared
 * slot listing exactly this recording.
 */
function crossRunDecision(
  views: RecordingBookingView[] | null,
  recordingId: string,
  ordinal: number,
): PlaybackDecision {
  if (!views) return { allowed: false, code: "FORBIDDEN" };
  const slots = views.flatMap((view) => {
    const slot = view.slots.find((s) => s.ordinal === ordinal);
    return slot ? [slot] : [];
  });
  const otherRunPartIds = slots.flatMap((slot) =>
    slot.state === "catch_up" || slot.state === "shared"
      ? slot.parts.map((p) => p.recordingId)
      : [],
  );
  if (otherRunPartIds.includes(recordingId)) return { allowed: true };

  const last = slots.at(-1);
  if (!last) return { allowed: false, code: "FORBIDDEN" };
  return {
    allowed: false,
    code:
      last.state === "before_you_joined"
        ? "LATE_JOIN_HIDDEN"
        : "OWN_RECORDING_AVAILABLE",
  };
}

/**
 * Whether the viewer may play each recording as its host, a learner whose
 * slot lists it, or through another run's catch-up or shared slot. Reads the
 * targets' bookings once and each distinct run's other runs once. Operator and
 * organisation roles are decided by the caller.
 */
export async function playbackAccess(
  userId: string,
  targets: PlaybackTarget[],
  now: Date = new Date(),
): Promise<Map<string, PlaybackDecision>> {
  const decisions = new Map<string, PlaybackDecision>();
  if (targets.length === 0) return decisions;
  const own = await loadRecordingViews(
    [...new Set(targets.map((t) => t.appointmentId))],
    userId,
    now,
  );
  const pending: { target: PlaybackTarget; hiddenFromSeat: boolean }[] = [];
  for (const target of targets) {
    const view = own.get(target.appointmentId)?.view;
    if (view?.viewerRole === "host") {
      decisions.set(target.id, { allowed: true });
      continue;
    }
    let hiddenFromSeat = false;
    if (view?.viewerRole === "learner") {
      const listed = view.slots.some((s) =>
        s.parts.some((p) => p.recordingId === target.id),
      );
      if (target.expired || listed) {
        decisions.set(target.id, { allowed: true });
        continue;
      }
      // A late seat on this run still lets another of the viewer's runs fill from it.
      hiddenFromSeat =
        view.slots.find((s) => s.ordinal === target.ordinal)?.state ===
        "before_you_joined";
    }
    pending.push({ target, hiddenFromSeat });
  }
  const otherRuns = new Map<string, RecordingBookingView[] | null>();
  for (const { target, hiddenFromSeat } of pending) {
    if (!otherRuns.has(target.appointmentId)) {
      otherRuns.set(
        target.appointmentId,
        await crossRunViews(target.appointmentId, userId, now),
      );
    }
    const crossRun = crossRunDecision(
      otherRuns.get(target.appointmentId) ?? null,
      target.id,
      target.ordinal,
    );
    decisions.set(
      target.id,
      crossRun.allowed || !hiddenFromSeat
        ? crossRun
        : { allowed: false, code: "LATE_JOIN_HIDDEN" },
    );
  }
  return decisions;
}

/** `playbackAccess` for one recording: the playback route asks this. */
export async function viewerPlaybackAccess(
  userId: string,
  recording: PlaybackTarget,
): Promise<PlaybackDecision> {
  const decisions = await playbackAccess(userId, [recording]);
  return decisions.get(recording.id) ?? { allowed: false, code: "FORBIDDEN" };
}
