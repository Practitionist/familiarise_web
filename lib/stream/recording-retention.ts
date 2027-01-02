/**
 * Platform recording retention: one pure deadline rule plus the daily
 * `expire-recordings` job that applies it and deletes the stored assets, and
 * owns abandoned upload sessions and unnamed objects in the recordings bucket.
 */

import { stageRecordingUploadClosedNotice } from "@/lib/storage/upload-closed-notice";
import {
  RECORDING_EXPIRY_NOTICE_DAYS,
  stageRecordingExpiringNotice,
} from "@/lib/stream/recording-expiry-notice";
import {
  MultipartUploadStatus,
  OrgAuditCategory,
  Prisma,
  RecordingStatus,
  RecordingStorageType,
} from "@prisma/client";
import prisma, { type PrismaLike } from "@/lib/prisma";
import { z } from "zod";
import {
  createRunFailureReporter,
  type RunFailureReporter,
} from "@/lib/observability/run-failures";
import { isId } from "@/schemas/common/id";
export const retentionProgressSchema = z.object({
  due: z.string().nullable(),
  lapsed: z.string().nullable(),
  copies: z.string().nullable(),
  orphans: z.string().nullable().default(null),
  expiring: z.string().nullable().default(null),
  /** The `startAfter` of each bucket page the guards refused ("" for the first page), oldest first, for staff review. */
  refusedOrphanPages: z.array(z.string()).default([]),
});
import { AUDIT_ACTIONS } from "@/lib/enterprise/audit-actions";
import { reportConfigSkip, type ConfigSkip } from "@/lib/cron/config-skip";
import { readJobCheckpoint, withCronLock } from "@/lib/cron/with-cron-lock";
import { isUniqueViolation } from "@/lib/db/pg-errors";
import { reportSentryMessage } from "@/lib/observability/report";
import { orphanPageRefusal } from "@/lib/storage/orphan-page-guard";
import {
  abortUploadWhere,
  assembledCutoff,
  expiredLiveUploadWhere,
  findRecordingUploads,
  reapExpiredUpload,
  reconcileExpiredOpenUpload,
  releaseUploadStorage,
} from "@/lib/storage/multipart-upload";
import {
  deleteR2Object,
  isR2Configured,
  listR2Keys,
} from "@/lib/storage/r2-client";
import { streamLogger } from "@/lib/stream-logger";
import { deleteRecordingAssets } from "@/lib/stream/recording-storage";
import { recordingAttemptStoragePath } from "@/lib/stream/recording-transfer-service";
import { RecordingService } from "@/lib/stream/recording-service";
import { mapBounded } from "@/lib/stream/batch";
import { streamCopyExpiresAt } from "@/lib/stream/recording-utils";
import { RECORDING_RETENTION_SCHEDULE } from "@/lib/stream/recording-retention-schedule";
import { mentorshipPlanEnd } from "@/lib/booking/entitlement";

const DAY_MS = 24 * 60 * 60 * 1000;
const STREAM_REFRESH_WINDOW_DAYS = 15;
const ONE_TO_ONE_RETENTION_DAYS = RECORDING_RETENTION_SCHEDULE.oneToOneDays;
const MENTORSHIP_RETENTION_DAYS = RECORDING_RETENTION_SCHEDULE.mentorshipDays;
const GROUP_RETENTION_DAYS = RECORDING_RETENTION_SCHEDULE.groupDays;
/** Floor of the owner-set org cap; bounds which rows are worth scanning. */
export const MIN_ORG_RETENTION_DAYS = 7;
const DEFAULT_EXPIRE_LIMIT = 10;
const SCAN_PAGE_SIZE = 25;
const MAX_SCANNED_PER_RUN = 25;
/** Stream's copy outlives the size-verified R2 copy by a day, the window in which a bad copy can still be re-pulled. */
const STREAM_COPY_DELETE_DELAY_MS = DAY_MS;
const STREAM_COPY_DELETE_LIMIT = 50;
/** The storage arms start no new row past this, well inside the 15-minute lease and worker ceiling. */
const RUN_BUDGET_MS = 10 * 60 * 1000;
/** An assembled upload no browser verified in this long is verified by the sweep. */
const UNVERIFIED_UPLOAD_GRACE_MS = 10 * 60 * 1000;
/** Pages of expired uploads one run reads, each past the inconclusive rows of the ones before. */
const EXPIRED_UPLOAD_PAGES = 4;
/** A settled upload row is kept this long for a resuming browser to read. */
const SETTLED_UPLOAD_KEEP_MS = DAY_MS;
/** An unnamed object younger than this may belong to a write whose row is not committed yet. */
export const ORPHAN_MIN_AGE_MS = 2 * DAY_MS;
/** One ListObjectsV2 page per run; the checkpoint resumes after its last key. */
export const ORPHAN_PAGE_KEYS = 200;
/** The checkpoint keeps the newest this many refused-page cursors. */
const REFUSED_ORPHAN_PAGES_KEPT = 20;
const ORPHAN_DELETE_CONCURRENCY = 10;
const R2_CALL_TIMEOUT_MS = 15_000;
export const RECORDINGS_PREFIX = "recordings/";
const ATTEMPT_KEY = /^recordings\/([^/]+)\/attempt-(\d+)\.mp4$/;
const SETTLED_UPLOAD_STATUSES: MultipartUploadStatus[] = [
  MultipartUploadStatus.DONE,
  MultipartUploadStatus.REJECTED,
  MultipartUploadStatus.ABORTED,
];
const R2_SKIP: ConfigSkip = "R2 recordings bucket not configured";
/** Live rows: the only rows retention may expire. */
const retainableWhere = {
  status: { in: [RecordingStatus.READY, RecordingStatus.AVAILABLE] },
} satisfies Prisma.RecordingWhereInput;

/** What the recording's session was; end dates in the future mean "still running". */
type RetentionSession =
  | { kind: "CONSULTATION"; sessionEndedAt: Date }
  | { kind: "TRIAL"; sessionEndedAt: Date }
  | { kind: "MENTORSHIP"; mentorshipEndsAt: Date }
  | { kind: "WEBINAR"; sessionEndedAt: Date }
  | { kind: "CLASS"; lastSessionEndsAt: Date };

export interface RetentionInput {
  now: Date;
  recordedAt: Date;
  /** Null when the recording's appointment cannot be resolved. */
  session: RetentionSession | null;
  /** The shortest limit of the organisations behind the session (`shortestOrgLimit`); null when none set one. */
  orgRetentionDays: number | null;
}

const addDays = (date: Date, days: number) =>
  new Date(date.getTime() + days * DAY_MS);

function platformDeadline(input: RetentionInput): Date | null {
  const { session, now } = input;
  if (!session) return addDays(input.recordedAt, ONE_TO_ONE_RETENTION_DAYS);
  switch (session.kind) {
    case "CONSULTATION":
    case "TRIAL":
      return addDays(session.sessionEndedAt, ONE_TO_ONE_RETENTION_DAYS);
    case "MENTORSHIP":
      return session.mentorshipEndsAt > now
        ? null
        : addDays(session.mentorshipEndsAt, MENTORSHIP_RETENTION_DAYS);
    case "WEBINAR":
      return addDays(session.sessionEndedAt, GROUP_RETENTION_DAYS);
    case "CLASS":
      return session.lastSessionEndsAt > now
        ? null
        : addDays(session.lastSessionEndsAt, GROUP_RETENTION_DAYS);
  }
}

/**
 * When a recording is deleted, or null while its mentorship or class still
 * runs; an org cap can only shorten the platform schedule.
 */
export function recordingRetentionDeadline(input: RetentionInput): Date | null {
  const platform = platformDeadline(input);
  if (input.orgRetentionDays === null) return platform;
  const cap = addDays(input.recordedAt, input.orgRetentionDays);
  return platform && platform < cap ? platform : cap;
}

/** The organisation that owns a plan, and how long it keeps recordings. */
export const planRetentionOrgSelect = {
  organizationId: true,
  organization: { select: { streamRecordingRetentionDays: true } },
} as const;
const webinarPlanOrg = {
  select: { webinarPlan: { select: planRetentionOrgSelect } },
} as const;
const classPlanOrg = {
  select: { classPlan: { select: planRetentionOrgSelect } },
} as const;

const mentorshipEndSelect = {
  id: true,
  planEndsAt: true,
  schedulingPeriodStartsAt: true,
  schedulingTimezone: true,
  mentorshipPlan: { select: { durationInMonths: true } },
  cancelledAt: true,
} satisfies Prisma.MentorshipSelect;

const mentorshipRetentionSelect = {
  ...mentorshipEndSelect,
  mentorshipPlan: {
    select: {
      ...mentorshipEndSelect.mentorshipPlan.select,
      ...planRetentionOrgSelect,
    },
  },
} satisfies Prisma.MentorshipSelect;

type MentorshipEnd = Prisma.MentorshipGetPayload<{
  select: typeof mentorshipEndSelect;
}>;

const endOf = (sub: MentorshipEnd): Date => {
  const planEnd = mentorshipPlanEnd(sub);
  return sub.cancelledAt && sub.cancelledAt < planEnd
    ? sub.cancelledAt
    : planEnd;
};

/** A renewal continues the mentorship, so its end is the last renewal's end. */
async function mentorshipChainEnd(
  start: MentorshipEnd,
  deadline = Infinity,
  db: PrismaLike = prisma,
): Promise<Date> {
  let current = start;
  for (let hop = 0; hop < 60; hop++) {
    if (Date.now() >= deadline)
      throw new Error("Retention resolution time budget exhausted");
    const next = await db.mentorship.findUnique({
      where: { renewedFromMentorshipId: current.id },
      select: mentorshipEndSelect,
    });
    if (!next) return endOf(current);
    current = next;
  }
  throw new Error("Retention renewal chain exceeded its safe resolution bound");
}

/** Occurrences that still run; a class's last one sets its retention clock. */
const liveOccurrenceWhere = {
  deletedAt: null,
  hostCancelledAt: null,
  voidedAt: null,
  isTentative: false,
} satisfies Prisma.AppointmentOccurrenceWhereInput;

const candidateSelect = {
  id: true,
  recordedAt: true,
  organizationId: true,
  organization: { select: { streamRecordingRetentionDays: true } },
  meeting: {
    select: {
      endedAt: true,
      occurrence: {
        select: {
          endsAt: true,
          appointment: {
            select: {
              consultationId: true,
              webinarId: true,
              classId: true,
              consultation: {
                select: {
                  consultationPlan: { select: planRetentionOrgSelect },
                },
              },
              webinar: webinarPlanOrg,
              class: classPlanOrg,
              mentorship: { select: mentorshipRetentionSelect },
              trial: {
                select: {
                  id: true,
                  mentorshipPlan: { select: planRetentionOrgSelect },
                },
              },
              occurrences: {
                where: liveOccurrenceWhere,
                orderBy: { endsAt: "desc" },
                take: 1,
                select: { endsAt: true },
              },
              extraOf: {
                select: {
                  classId: true,
                  class: classPlanOrg,
                  mentorship: { select: mentorshipRetentionSelect },
                  occurrences: {
                    where: liveOccurrenceWhere,
                    orderBy: { endsAt: "desc" },
                    take: 1,
                    select: { endsAt: true },
                  },
                },
              },
            },
          },
        },
      },
    },
  },
} satisfies Prisma.RecordingSelect;

type Candidate = Prisma.RecordingGetPayload<{
  select: typeof candidateSelect;
}>;

/** The plan the session was sold on, with the organisation that owns it. An extra session's is its class's or mentorship's. */
function planOrgOf({ meeting }: Pick<Candidate, "meeting">) {
  const { extraOf, ...own } = meeting.occurrence.appointment;
  const sold = extraOf ?? own;
  return (
    sold.mentorship?.mentorshipPlan ??
    sold.class?.classPlan ??
    own.webinar?.webinarPlan ??
    own.trial?.mentorshipPlan ??
    own.consultation?.consultationPlan ??
    null
  );
}

/**
 * The shorter of two promises: the host organisation's, which owns the plan whoever paid, and that of the
 * organisation the booking belongs to.
 */
function shortestOrgLimit(
  candidate: Pick<Candidate, "meeting" | "organization">,
): number | null {
  const limits = [
    planOrgOf(candidate)?.organization?.streamRecordingRetentionDays,
    candidate.organization?.streamRecordingRetentionDays,
  ].flatMap((days) => days ?? []);
  return limits.length > 0 ? Math.min(...limits) : null;
}

/** Recordings of one mentorship share its renewal chain, so a page walks each chain once. */
function cachedChainEnd(
  start: MentorshipEnd,
  cache: Map<string, Promise<Date>>,
  deadline = Infinity,
  db: PrismaLike = prisma,
): Promise<Date> {
  const hit = cache.get(start.id);
  if (hit) return hit;
  const end = mentorshipChainEnd(start, deadline, db);
  cache.set(start.id, end);
  return end;
}

async function resolveSession(
  candidate: Candidate,
  chainEnds = new Map<string, Promise<Date>>(),
  deadline = Infinity,
  db: PrismaLike = prisma,
): Promise<RetentionSession | null> {
  const occurrence = candidate.meeting.occurrence;
  const appointment = occurrence.appointment;
  const sessionEndedAt = candidate.meeting.endedAt ?? occurrence.endsAt;
  if (appointment.webinarId) return { kind: "WEBINAR", sessionEndedAt };
  const parent = appointment.extraOf;
  if (parent) {
    // An extra is kept by its parent's rule, and counts from itself when it ran after the parent ended.
    const noEarlier = (end: Date) =>
      end > sessionEndedAt ? end : sessionEndedAt;
    return parent.mentorship
      ? {
          kind: "MENTORSHIP",
          mentorshipEndsAt: noEarlier(
            await cachedChainEnd(parent.mentorship, chainEnds, deadline, db),
          ),
        }
      : {
          kind: "CLASS",
          lastSessionEndsAt: noEarlier(
            parent.occurrences[0]?.endsAt ?? sessionEndedAt,
          ),
        };
  }
  if (appointment.classId) {
    return {
      kind: "CLASS",
      lastSessionEndsAt: appointment.occurrences[0]?.endsAt ?? sessionEndedAt,
    };
  }
  if (appointment.mentorship) {
    return {
      kind: "MENTORSHIP",
      mentorshipEndsAt: await cachedChainEnd(
        appointment.mentorship,
        chainEnds,
        deadline,
        db,
      ),
    };
  }
  // A trial is a single 1:1 session, whatever it converted into.
  if (appointment.trial) return { kind: "TRIAL", sessionEndedAt };
  if (appointment.consultationId) {
    return { kind: "CONSULTATION", sessionEndedAt };
  }
  return null;
}

/** The occurrence fields the retention rule reads, for a session that has no recording yet. */
export const retentionOccurrenceSelect =
  candidateSelect.meeting.select.occurrence.select;

type RetentionOccurrence = Prisma.AppointmentOccurrenceGetPayload<{
  select: typeof retentionOccurrenceSelect;
}>;

/**
 * When a recording of this session, recorded at its start, would be deleted
 * (null: not while the mentorship or class runs). Reads the renewal chain on `db`.
 */
export async function sessionRetentionDeadline(
  db: PrismaLike,
  session: {
    startsAt: Date;
    meetingEndedAt: Date | null;
    occurrence: RetentionOccurrence;
    /** The booking's own organisation's limit; the host organisation's is read off the plan. */
    orgRetentionDays: number | null;
  },
  now: Date,
  chainEnds = new Map<string, Promise<Date>>(),
): Promise<Date | null> {
  const candidate: Candidate = {
    id: "",
    recordedAt: session.startsAt,
    organizationId: null,
    organization: { streamRecordingRetentionDays: session.orgRetentionDays },
    meeting: {
      endedAt: session.meetingEndedAt,
      occurrence: session.occurrence,
    },
  };
  return recordingRetentionDeadline({
    now,
    recordedAt: session.startsAt,
    session: await resolveSession(candidate, chainEnds, Infinity, db),
    orgRetentionDays: shortestOrgLimit(candidate),
  });
}

/** What a recording's "kept until" label says; computed by the same rule the sweep applies. */
export type RecordingRetentionLabel =
  { kind: "DATE"; until: Date } | { kind: "WHILE_ACTIVE" };

/** Retention labels for a page of recordings, keyed by recording id. */
export async function recordingRetentionLabels(
  recordingIds: readonly string[],
  now: Date = new Date(),
): Promise<Map<string, RecordingRetentionLabel>> {
  const labels = new Map<string, RecordingRetentionLabel>();
  if (recordingIds.length === 0) return labels;
  const rows = await prisma.recording.findMany({
    relationLoadStrategy: "join",
    where: { id: { in: [...recordingIds] } },
    select: candidateSelect,
  });
  const chainEnds = new Map<string, Promise<Date>>();
  for (const row of rows) {
    const until = recordingRetentionDeadline({
      now,
      recordedAt: row.recordedAt,
      session: await resolveSession(row, chainEnds),
      orgRetentionDays: shortestOrgLimit(row),
    });
    labels.set(
      row.id,
      until ? { kind: "DATE", until } : { kind: "WHILE_ACTIVE" },
    );
  }
  return labels;
}

interface ExpireRecordingsResult {
  success: boolean;
  scanned: number;
  lapsed: number;
  expired: number;
  cleaned: number;
  streamCopiesDeleted: number;
  /** Upload sessions aborted: expired, uploaderless, or refused by the sweep's verify. */
  uploadsAborted: number;
  uploadsVerified: number;
  uploadsRejected: number;
  uploadRowsDeleted: number;
  orphanKeysListed: number;
  orphansDeleted: number;
  /** Recordings within the expiry notice window this run told their watchers about (or found already told). */
  expiringNoticed: number;
  /** Why this run's bucket page deleted nothing although it held unnamed old objects. */
  orphanPageRefused: string | null;
  /** The upload and bucket arms did not run; retention still did. */
  storageSkipped?: ConfigSkip;
  failed: number;
  errors: string[];
  checkpoint: string | null;
}

type RescueOutcome =
  | { kind: "refreshed" | "absent" | "unresolved" }
  | { kind: "failed"; error: string };

/** Refresh a lapsed READY row's URL, or report whether Stream confirmed the copy gone. */
async function rescueLapsedStreamRecording(
  row: { id: string; streamCallId: string; streamRecordingId: string | null },
  now: Date,
): Promise<RescueOutcome> {
  const listing = await RecordingService.getCallRecordingsFromStream(
    row.streamCallId,
  );
  if (listing.status === "unavailable") {
    return { kind: "failed", error: listing.error };
  }
  if (listing.status === "call-not-found") return { kind: "absent" };

  const { recordings } = listing;
  // Match by filename when known; without one, only a sole segment is ours.
  const match = row.streamRecordingId
    ? recordings.find((r) => r.filename === row.streamRecordingId)
    : recordings.length === 1
      ? recordings[0]
      : undefined;
  if (!match) {
    return row.streamRecordingId || recordings.length === 0
      ? { kind: "absent" }
      : { kind: "unresolved" };
  }
  if (!match.url) return { kind: "unresolved" };

  const computedExpiry = streamCopyExpiresAt(new Date(match.end_time));
  await prisma.recording.updateMany({
    where: {
      id: row.id,
      status: RecordingStatus.READY,
      storageType: RecordingStorageType.STREAM_S3,
    },
    data: {
      recordingUrl: match.url,
      streamUrlExpiresAt:
        computedExpiry > now ? computedExpiry : addDays(now, 1),
    },
  });
  return { kind: "refreshed" };
}

/**
 * READY rows whose Stream URL lapsed before the R2 copy finished. Inside the
 * refresh window a row expires only when Stream confirms the copy is gone; a
 * failed read leaves it READY for the next run. Older rows are past Stream's
 * 14-day retention, and a row with no call id has nothing to ask.
 */
type RetentionProgress = z.infer<typeof retentionProgressSchema>;

async function expireLapsedCopies(
  now: Date,
  result: ExpireRecordingsResult,
  failedIds: string[],
  limit: number,
  progress: RetentionProgress,
): Promise<void> {
  const refreshCutoff = addDays(now, -STREAM_REFRESH_WINDOW_DAYS);
  const lapsedWhere = {
    status: RecordingStatus.READY,
    storageType: RecordingStorageType.STREAM_S3,
    streamUrlExpiresAt: { lt: now },
  } satisfies Prisma.RecordingWhereInput;
  const readPage = (after: string | null) =>
    prisma.recording.findMany({
      where: { ...lapsedWhere, ...(after ? { id: { gt: after } } : {}) },
      orderBy: { id: "asc" },
      take: limit,
      select: {
        id: true,
        recordedAt: true,
        streamCallId: true,
        streamRecordingId: true,
      },
    });
  let rows = await readPage(progress.lapsed);
  if (!rows.length && progress.lapsed) rows = await readPage(null);
  const outcomes = await mapBounded(rows, async (row) => {
    try {
      return row.recordedAt >= refreshCutoff && row.streamCallId
        ? await rescueLapsedStreamRecording(
            { ...row, streamCallId: row.streamCallId },
            now,
          )
        : ({ kind: "absent" } as const);
    } catch (error) {
      return { kind: "failed", error: errorText(error) } as const;
    }
  });
  const absentIds: string[] = [];
  outcomes.forEach((outcome, i) => {
    if (outcome.kind === "absent") absentIds.push(rows[i].id);
    if (outcome.kind === "failed") {
      result.failed++;
      failedIds.push(rows[i].id);
      result.errors.push(`lapsed recording=${rows[i].id}: ${outcome.error}`);
    }
  });
  const lapsed = await prisma.recording.updateMany({
    where: { ...lapsedWhere, id: { in: absentIds } },
    data: {
      status: RecordingStatus.EXPIRED,
      recordingUrl: null,
      removedAt: now,
      removalReason: "COPY_LAPSED",
    },
  });
  result.lapsed = lapsed.count;
  progress.lapsed = rows.at(-1)?.id ?? null;
}

const errorText = (error: unknown) =>
  error instanceof Error ? error.message : String(error);

/** Recordings of a booking, or of a session on a plan, of an organisation matching `org`. */
function limitedTo(
  org: Prisma.OrganizationWhereInput,
): Prisma.RecordingWhereInput[] {
  const organization = { is: org };
  const sold: Prisma.AppointmentWhereInput[] = [
    { class: { classPlan: { organization } } },
    { mentorship: { mentorshipPlan: { organization } } },
  ];
  return [
    { organization },
    {
      meeting: {
        occurrence: {
          appointment: {
            OR: [
              ...sold,
              { extraOf: { is: { OR: sold } } },
              { consultation: { consultationPlan: { organization } } },
              { webinar: { webinarPlan: { organization } } },
              { trial: { mentorshipPlan: { organization } } },
            ],
          },
        },
      },
    },
  ];
}

/**
 * Rows that can be due by age alone: the platform schedule (365 days for
 * group sessions, and never for a class with sessions still ahead) or the
 * limit of the booking's or the plan's organisation, whichever is shorter.
 */
async function dueScanWhere(now: Date): Promise<Prisma.RecordingWhereInput> {
  const cutoff = (days: number) => new Date(now.getTime() - days * DAY_MS);
  const olderThan = (days: number) => ({ lt: cutoff(days) });
  // One arm per distinct cap, not per org, keeps the predicate bounded.
  const caps = await prisma.organization.findMany({
    where: { streamRecordingRetentionDays: { not: null } },
    distinct: ["streamRecordingRetentionDays"],
    select: { streamRecordingRetentionDays: true },
  });
  return {
    ...retainableWhere,
    OR: [
      {
        recordedAt: olderThan(GROUP_RETENTION_DAYS),
        meeting: {
          occurrence: {
            appointment: {
              OR: [
                { class: { is: null } },
                {
                  occurrences: {
                    none: { ...liveOccurrenceWhere, endsAt: { gt: now } },
                  },
                },
              ],
            },
          },
        },
      },
      {
        recordedAt: olderThan(ONE_TO_ONE_RETENTION_DAYS),
        meeting: {
          occurrence: {
            appointment: { webinar: { is: null }, class: { is: null } },
          },
        },
      },
      // A cap is due at recordedAt + cap <= now, so its cutoff is inclusive.
      ...caps.flatMap(({ streamRecordingRetentionDays: days }) =>
        days === null
          ? []
          : [
              {
                OR: limitedTo({ streamRecordingRetentionDays: days }),
                recordedAt: { lte: cutoff(days) },
              },
            ],
      ),
    ],
  };
}

async function isDue(
  candidate: Candidate,
  now: Date,
  resolutionDeadline: number,
): Promise<boolean> {
  const deadline = recordingRetentionDeadline({
    now,
    recordedAt: candidate.recordedAt,
    session: await resolveSession(candidate, undefined, resolutionDeadline),
    orgRetentionDays: shortestOrgLimit(candidate),
  });
  return deadline !== null && deadline <= now;
}

/**
 * One page per run of recordings whose retention ends within
 * RECORDING_EXPIRY_NOTICE_DAYS, at most `limit` told; the notice claims each
 * recording and deadline, so the cursor passing it again tells nobody twice.
 */
async function warnExpiringRecordings(
  now: Date,
  limit: number,
  result: ExpireRecordingsResult,
  progress: RetentionProgress,
  failedIds: string[],
): Promise<void> {
  const warnBy = addDays(now, RECORDING_EXPIRY_NOTICE_DAYS);
  const where = await dueScanWhere(warnBy);
  const readPage = (after: string | null) =>
    prisma.recording.findMany({
      where: { ...where, ...(after ? { id: { gt: after } } : {}) },
      select: candidateSelect,
      orderBy: { id: "asc" },
      take: SCAN_PAGE_SIZE,
    });
  let page = await readPage(progress.expiring);
  if (!page.length && progress.expiring) page = await readPage(null);
  if (!page.length) progress.expiring = null;
  const resolutionDeadline = Date.now() + 60_000;
  for (const candidate of page) {
    if (result.expiringNoticed >= limit || Date.now() >= resolutionDeadline) {
      return;
    }
    progress.expiring = candidate.id;
    try {
      const deadline = recordingRetentionDeadline({
        now,
        recordedAt: candidate.recordedAt,
        session: await resolveSession(candidate, undefined, resolutionDeadline),
        orgRetentionDays: shortestOrgLimit(candidate),
      });
      if (!deadline || deadline <= now || deadline > warnBy) continue;
      // join-loading: allow webhook, job, sweep or post-commit notify read, not on a request path
      const row = await prisma.recording.findUnique({
        where: { id: candidate.id },
        select: {
          title: true,
          meeting: {
            select: {
              occurrence: {
                select: {
                  ordinal: true,
                  appointment: {
                    select: {
                      id: true,
                      organizationId: true,
                      webinarId: true,
                      classId: true,
                      extraOf: { select: { id: true, classId: true } },
                    },
                  },
                },
              },
            },
          },
        },
      });
      const occurrence = row?.meeting?.occurrence;
      const appointment = occurrence?.appointment;
      if (!row || !occurrence || !appointment) continue;
      const classId = appointment.extraOf?.classId ?? appointment.classId;
      await stageRecordingExpiringNotice({
        recordingId: candidate.id,
        recordingTitle: row.title,
        deadline,
        ordinal: occurrence.ordinal,
        appointment: {
          id: appointment.id,
          organizationId: appointment.organizationId,
          webinar: appointment.webinarId ? { id: appointment.webinarId } : null,
          class: classId ? { id: classId } : null,
          extraOf: appointment.extraOf,
        },
      });
      result.expiringNoticed++;
    } catch (error) {
      result.failed++;
      failedIds.push(candidate.id);
      result.errors.push(
        `expiry notice recording=${candidate.id}: ${errorText(error)}`,
      );
    }
  }
}

/** A persistent ID bound rotates past active mentorships and failed rows. */
async function findDueRecordings(
  now: Date,
  limit: number,
  result: ExpireRecordingsResult,
  progress: RetentionProgress,
  failedIds: string[],
): Promise<Candidate[]> {
  const due: Candidate[] = [];
  const where = await dueScanWhere(now);
  const readPage = (after: string | null) =>
    prisma.recording.findMany({
      where: { ...where, ...(after ? { id: { gt: after } } : {}) },
      select: candidateSelect,
      orderBy: { id: "asc" },
      take: SCAN_PAGE_SIZE,
    });
  let page = await readPage(progress.due);
  if (!page.length && progress.due) page = await readPage(null);
  const deadline = Date.now() + 5 * 60 * 1000;
  for (const candidate of page) {
    if (due.length >= limit || Date.now() >= deadline) break;
    result.scanned++;
    try {
      if (await isDue(candidate, now, deadline)) due.push(candidate);
    } catch (error) {
      result.failed++;
      failedIds.push(candidate.id);
      result.errors.push(
        `retention recording=${candidate.id}: ${errorText(error)}`,
      );
    }
    progress.due = candidate.id;
  }
  if (!page.length) progress.due = null;
  return due;
}

/** A run that finds due rows but spends its whole scan budget may be leaving more unreached, so say so once. */
function reportScanSaturation(
  scanned: number,
  dueCount: number,
  limit: number,
): void {
  // A full page with nothing due is the cursor rotating through retained rows, not a backlog.
  if (scanned < MAX_SCANNED_PER_RUN || dueCount === 0 || dueCount >= limit) {
    return;
  }
  reportSentryMessage(
    `expire-recordings hit its ${MAX_SCANNED_PER_RUN}-row scan cap; due rows past it wait`,
    {
      subsystem: "stream",
      op: "expire-recordings",
      level: "warning",
      fingerprint: ["expire-recordings", "scan-cap"],
      extra: { scanned, due: dueCount },
    },
  );
}

/** CAS-expire one scope's due rows; org scopes write their audit row in the same transaction. */
async function expireGroup(
  organizationId: string | null,
  ids: string[],
): Promise<number> {
  const where: Prisma.RecordingWhereInput = {
    id: { in: ids },
    ...retainableWhere,
  };
  const data = {
    status: RecordingStatus.EXPIRED,
    recordingUrl: null,
    removedAt: new Date(),
    removalReason: "RETENTION" as const,
  };
  if (!organizationId) {
    return (await prisma.recording.updateMany({ where, data })).count;
  }
  return prisma.$transaction(async (tx) => {
    const expired = await tx.recording.updateManyAndReturn({
      where,
      data,
      select: { id: true },
    });
    if (expired.length > 0) {
      await tx.orgAuditLog.create({
        data: {
          organizationId,
          category: OrgAuditCategory.SYSTEM,
          action: AUDIT_ACTIONS.SYSTEM.STREAM_RECORDING_DELETED,
          description: `Expired ${expired.length} recording(s) past retention`,
          details: {
            recordingIds: expired.map((r) => r.id),
            count: expired.length,
          },
        },
      });
    }
    return expired.length;
  });
}

/**
 * Delete an EXPIRED row's stored assets, then clear its pointers. Stream's
 * copy is deleted too; its id stays when that call cannot be confirmed so the
 * daily sweep retries it. On R2 failure the pointers stay for the same reason.
 */
export async function purgeExpiredRecordingAssets(
  row: {
    id: string;
    storagePath: string | null;
    streamCallId: string | null;
    streamRecordingId: string | null;
  },
  failures?: RunFailureReporter,
): Promise<{ success: boolean; error?: string }> {
  // Dynamic import breaks the retention -> service -> decline -> retention cycle.
  const { deleteStreamRecordingCopy } =
    await import("@/lib/stream/recording-stream-delete");
  const streamCopy = await deleteStreamRecordingCopy(row);
  const deleted = await deleteRecordingAssets(row, failures);
  if (!deleted.success) return deleted;
  try {
    await prisma.recording.updateMany({
      where: { id: row.id, status: RecordingStatus.EXPIRED },
      data: {
        storagePath: null,
        thumbnailUrl: null,
        ...(streamCopy.success ? { streamRecordingId: null } : {}),
      },
    });
  } catch (error) {
    // The objects are gone; a pointer the database refuses to clear is retried by the sweep.
    return {
      success: false,
      error: error instanceof Error ? error.message : "pointer clear failed",
    };
  }
  if (!streamCopy.success) {
    return {
      success: false,
      error: streamCopy.error ?? "Stream copy was not removed",
    };
  }
  return { success: true };
}

/** Delete stored assets of EXPIRED rows that still point at them, including Stream's copy. */
async function cleanExpiredAssets(
  limit: number,
  result: ExpireRecordingsResult,
  failedIds: string[],
  failures: RunFailureReporter,
): Promise<void> {
  const rows = await prisma.recording.findMany({
    where: {
      status: RecordingStatus.EXPIRED,
      OR: [
        { storagePath: { not: null } },
        { thumbnailUrl: { not: null } },
        { streamRecordingId: { not: null } },
      ],
    },
    select: {
      id: true,
      storagePath: true,
      streamCallId: true,
      streamRecordingId: true,
    },
    orderBy: { updatedAt: "asc" },
    take: limit,
  });
  for (const row of rows) {
    const deleted = await purgeExpiredRecordingAssets(row, failures);
    if (!deleted.success) {
      result.failed++;
      failedIds.push(row.id);
      result.errors.push(`recording=${row.id}: ${deleted.error}`);
      // Requeue behind the rest so a stuck row cannot pin the head of the scan.
      await prisma.recording.updateMany({
        where: { id: row.id, status: RecordingStatus.EXPIRED },
        data: { updatedAt: new Date() },
      });
      continue;
    }
    result.cleaned++;
  }
}

/**
 * Delete Stream's copy of rows whose R2 copy was size-verified (`transferredAt`)
 * at least a day ago. Clearing `recordingUrl` marks it done; rows transferred
 * before the refresh window are past Stream's own 14-day retention.
 */
async function deleteTransferredStreamCopies(
  now: Date,
  result: ExpireRecordingsResult,
  failedIds: string[],
  limit: number,
  progress: RetentionProgress,
): Promise<void> {
  const readPage = (after: string | null) =>
    prisma.recording.findMany({
      where: {
        ...(after ? { id: { gt: after } } : {}),
        status: RecordingStatus.AVAILABLE,
        storageType: RecordingStorageType.PLATFORM,
        storagePath: { not: null },
        transferredAt: {
          lte: new Date(now.getTime() - STREAM_COPY_DELETE_DELAY_MS),
          gt: addDays(now, -STREAM_REFRESH_WINDOW_DAYS),
        },
        streamCallId: { not: null },
        streamRecordingId: { not: null },
        recordingUrl: { not: null },
      },
      orderBy: { id: "asc" },
      take: Math.min(limit, STREAM_COPY_DELETE_LIMIT),
      select: {
        id: true,
        streamCallId: true,
        streamRecordingId: true,
        recordingUrl: true,
      },
    });
  let rows = await readPage(progress.copies);
  if (!rows.length && progress.copies) rows = await readPage(null);
  progress.copies = rows.at(-1)?.id ?? null;
  if (rows.length === 0) return;
  // Dynamic import breaks the retention -> service -> decline -> retention cycle.
  const { deleteStreamRecordingCopy } =
    await import("@/lib/stream/recording-stream-delete");
  const outcomes = await mapBounded(
    rows,
    async (row): Promise<{ marked: number } | { error: string }> => {
      const deleted = await deleteStreamRecordingCopy(row);
      if (!deleted.success) return { error: deleted.error ?? "not deleted" };
      try {
        const marked = await prisma.recording.updateMany({
          where: {
            id: row.id,
            status: RecordingStatus.AVAILABLE,
            recordingUrl: row.recordingUrl,
          },
          data: { recordingUrl: null },
        });
        return { marked: marked.count };
      } catch (error) {
        return { error: errorText(error) };
      }
    },
  );
  outcomes.forEach((outcome, i) => {
    if ("marked" in outcome) {
      result.streamCopiesDeleted += outcome.marked;
      return;
    }
    result.failed++;
    failedIds.push(rows[i].id);
    result.errors.push(`stream copy recording=${rows[i].id}: ${outcome.error}`);
  });
}

/** What the storage arms share in one run: the row bound, the time bound (epoch ms) and the run's failure lines. */
interface StorageRun {
  now: Date;
  limit: number;
  deadline: number;
  outOfTime: () => boolean;
  result: ExpireRecordingsResult;
  failures: string[];
}

/** An assembled upload whose browser went away after complete, still inside its window; past it only the reap arm ends it. */
function unverifiedUploadWhere(now: Date) {
  return {
    status: MultipartUploadStatus.ASSEMBLED,
    updatedAt: {
      lt: new Date(now.getTime() - UNVERIFIED_UPLOAD_GRACE_MS),
      gt: assembledCutoff(now),
    },
  } satisfies Prisma.MultipartUploadWhereInput;
}

/** A finished upload row a resuming browser no longer needs. */
function settledUploadWhere(now: Date) {
  return {
    status: { in: SETTLED_UPLOAD_STATUSES },
    updatedAt: { lt: new Date(now.getTime() - SETTLED_UPLOAD_KEEP_MS) },
  } satisfies Prisma.MultipartUploadWhereInput;
}

/**
 * Expired OPEN or ASSEMBLED sessions: CAS to ABORTED, then release R2 outside any
 * transaction. An OPEN one is first aborted at R2 and read back; completed or inconclusive is not reaped.
 * A page with inconclusive rows is followed by the next one without them, so they never hold back the
 * rows behind; `updatedAt` stays untouched because it times an ASSEMBLED session's window.
 */
async function reapExpiredUploads(run: StorageRun): Promise<void> {
  const inconclusive: string[] = [];
  let settled = 0;
  for (let page = 0; page < EXPIRED_UPLOAD_PAGES; page++) {
    const where = expiredLiveUploadWhere(run.now);
    const sessions = await findRecordingUploads(
      inconclusive.length > 0
        ? { AND: [where, { id: { notIn: inconclusive } }] }
        : where,
      run.limit,
    );
    const skipped = inconclusive.length;
    for (const session of sessions) {
      if (run.outOfTime() || settled >= run.limit) return;
      if (session.status === MultipartUploadStatus.OPEN) {
        const check = await reconcileExpiredOpenUpload(session, run.deadline);
        if (check.kind === "inconclusive") {
          run.failures.push(check.failure);
          inconclusive.push(session.id);
          continue;
        }
        if (check.kind === "completed") {
          settled++;
          continue;
        }
      }
      const { aborted, failures } = await reapExpiredUpload(
        session,
        run.now,
        run.deadline,
        (tx) =>
          stageRecordingUploadClosedNotice(tx, session, { outcome: "expired" }),
      );
      settled++;
      if (aborted) run.result.uploadsAborted++;
      run.failures.push(...failures);
    }
    if (sessions.length < run.limit || inconclusive.length === skipped) return;
  }
}

/**
 * Runs the route's verify as the uploader; an upload with no uploader left is aborted. Like the reap, a page with
 * uploads it could not read is followed by the next one without them, so they never hold back the ones behind.
 */
async function verifyAbandonedUploads(run: StorageRun): Promise<void> {
  const unread: string[] = [];
  let settled = 0;
  for (let page = 0; page < EXPIRED_UPLOAD_PAGES; page++) {
    const where = unverifiedUploadWhere(run.now);
    const sessions = await findRecordingUploads(
      unread.length > 0 ? { AND: [where, { id: { notIn: unread } }] } : where,
      run.limit,
    );
    const skipped = unread.length;
    for (const session of sessions) {
      if (run.outOfTime() || settled >= run.limit) return;
      if (await verifyAbandonedUpload(run, session)) settled++;
      else unread.push(session.id);
    }
    if (sessions.length < run.limit || unread.length === skipped) return;
  }
}

/** One abandoned upload; false when its object could not be read or its verify failed, so it waits for a later run. */
async function verifyAbandonedUpload(
  run: StorageRun,
  session: Awaited<ReturnType<typeof findRecordingUploads>>[number],
): Promise<boolean> {
  if (!session.uploadedById) {
    const { aborted, failures } = await abortUploadWhere(
      session,
      { status: MultipartUploadStatus.ASSEMBLED, uploadedById: null },
      run.deadline,
    );
    if (aborted) run.result.uploadsAborted++;
    run.failures.push(...failures);
    return true;
  }
  // Dynamic import: recording-upload reads this module's retention rule at load.
  const { verifyRecordingUpload } =
    await import("@/lib/stream/recording-upload");
  try {
    const outcome = await verifyRecordingUpload(session, session.uploadedById, {
      notifyUploader: true,
    });
    if (outcome.kind === "done") run.result.uploadsVerified++;
    if (outcome.kind === "rejected") run.result.uploadsRejected++;
    if (outcome.kind === "refused") run.result.uploadsAborted++;
    if (outcome.kind === "unavailable") {
      run.failures.push(`upload ${session.id}: object could not be read`);
      return false;
    }
    return true;
  } catch (error) {
    // The route's verify took the pre-allocated recording id first.
    if (isUniqueViolation(error)) return true;
    run.failures.push(`upload ${session.id}: ${errorText(error)}`);
    return false;
  }
}

/**
 * Deletes DONE rows, and REJECTED or ABORTED rows once R2 confirms the upload
 * and the object are gone; an unconfirmed row is kept, requeued behind the rest.
 */
async function deleteSettledUploads(run: StorageRun): Promise<void> {
  const rows = await findRecordingUploads(
    settledUploadWhere(run.now),
    run.limit,
  );
  const ids: string[] = [];
  for (const row of rows) {
    if (row.status === MultipartUploadStatus.DONE) {
      ids.push(row.id);
      continue;
    }
    if (run.outOfTime()) break;
    const failures = await releaseUploadStorage([row], {
      deadline: run.deadline,
    });
    if (failures.length === 0) {
      ids.push(row.id);
      continue;
    }
    run.failures.push(...failures);
    await prisma.multipartUpload.updateMany({
      where: { id: row.id, status: row.status },
      data: { updatedAt: new Date() },
    });
  }
  if (ids.length === 0) return;
  const deleted = await prisma.multipartUpload.deleteMany({
    where: { id: { in: ids }, status: { in: SETTLED_UPLOAD_STATUSES } },
  });
  run.result.uploadRowsDeleted += deleted.count;
}

/**
 * Keys on the page some row names: a recording's object, a live upload's
 * object, or a TRANSFERRING recording's current attempt. The three reads share
 * one read-only repeatable-read snapshot, so a verify committing between them
 * cannot hide a key from both. A database error throws.
 */
export async function namedRecordingKeys(keys: string[]): Promise<Set<string>> {
  const attemptIds = [
    ...new Set(
      keys.flatMap((key) => ATTEMPT_KEY.exec(key)?.[1] ?? []).filter(isId),
    ),
  ];
  const [recordings, uploads, transferring] = await prisma.$transaction(
    async (tx) => {
      await tx.$executeRaw`SET TRANSACTION READ ONLY`;
      const recordings = await tx.recording.findMany({
        where: { storagePath: { in: keys } },
        select: { storagePath: true },
      });
      const uploads = await tx.multipartUpload.findMany({
        where: {
          storageKey: { in: keys },
          status: {
            in: [MultipartUploadStatus.OPEN, MultipartUploadStatus.ASSEMBLED],
          },
        },
        select: { storageKey: true },
      });
      const transferring =
        attemptIds.length > 0
          ? await tx.recording.findMany({
              where: {
                id: { in: attemptIds },
                status: RecordingStatus.TRANSFERRING,
              },
              select: { id: true, transferAttempts: true },
            })
          : [];
      return [recordings, uploads, transferring] as const;
    },
    { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
  );
  // A TRANSFERRING row's current attempt may sit on another page: only keys listed here count.
  const listed = new Set(keys);
  return new Set(
    [
      ...recordings.flatMap((r) => r.storagePath ?? []),
      ...uploads.map((u) => u.storageKey),
      ...transferring.map((r) =>
        recordingAttemptStoragePath(r.id, r.transferAttempts),
      ),
    ].filter((key) => listed.has(key)),
  );
}

/** One R2 call's signal: the per-call cap, or sooner at the run's deadline. */
const r2CallSignal = (run: StorageRun) =>
  AbortSignal.timeout(
    Math.max(0, Math.min(R2_CALL_TIMEOUT_MS, run.deadline - Date.now())),
  );

/** Deletes `keys` a chunk at a time; `finished` is false when the run's budget stopped it first. */
async function deleteOrphanKeys(keys: string[], run: StorageRun) {
  let deleted = 0;
  for (let i = 0; i < keys.length; i += ORPHAN_DELETE_CONCURRENCY) {
    if (run.outOfTime()) return { deleted, finished: false };
    const chunk = keys.slice(i, i + ORPHAN_DELETE_CONCURRENCY);
    const results = await Promise.all(
      chunk.map((key) =>
        deleteR2Object({ key, signal: r2CallSignal(run) }).catch(
          (error: unknown) => ({
            success: false,
            error: errorText(error),
          }),
        ),
      ),
    );
    results.forEach((res, j) => {
      if (res.success) deleted++;
      else run.failures.push(`${chunk[j]}: ${res.error ?? "delete failed"}`);
    });
  }
  return { deleted, finished: true };
}

/** Records or clears one page's cursor in the refused list, newest last. */
function markOrphanPage(
  progress: RetentionProgress,
  cursor: string,
  refused: boolean,
): void {
  const others = progress.refusedOrphanPages.filter((c) => c !== cursor);
  progress.refusedOrphanPages = refused
    ? [...others, cursor].slice(-REFUSED_ORPHAN_PAGES_KEPT)
    : others;
}

/**
 * One checkpointed page of `recordings/`: deletes objects older than two days
 * that no row names. Deletes nothing when no row names any key on the page or
 * when more than half of its old keys would go, and keeps that page's cursor for staff
 * review; a listing or database error, or a run budget spent before the last
 * delete, leaves the checkpoint where it was, so the next run lists the page again.
 */
async function deleteRecordingOrphanPage(
  run: StorageRun,
  progress: RetentionProgress,
): Promise<void> {
  if (run.outOfTime()) return;
  const cursor = progress.orphans ?? "";
  const page = await listR2Keys({
    prefix: RECORDINGS_PREFIX,
    maxKeys: ORPHAN_PAGE_KEYS,
    signal: r2CallSignal(run),
    ...(progress.orphans ? { startAfter: progress.orphans } : {}),
  });
  const next = page.truncated ? (page.keys.at(-1) ?? null) : null;
  run.result.orphanKeysListed = page.objects.length;
  if (page.objects.length === 0) {
    progress.orphans = next;
    markOrphanPage(progress, cursor, false);
    return;
  }
  const named = await namedRecordingKeys(page.objects.map((o) => o.key));
  const old = page.objects.filter(
    (o) =>
      o.lastModified !== null &&
      run.now.getTime() - o.lastModified.getTime() > ORPHAN_MIN_AGE_MS,
  );
  const orphans = old.map((o) => o.key).filter((key) => !named.has(key));
  progress.orphans = next;
  // The majority is judged over the old keys, so new uploads cannot dilute it.
  run.result.orphanPageRefused = orphanPageRefusal(
    { keys: old.length, named: named.size, orphans: orphans.length },
    "old keys",
  );
  markOrphanPage(progress, cursor, run.result.orphanPageRefused !== null);
  if (orphans.length === 0 || run.result.orphanPageRefused) return;
  const { deleted, finished } = await deleteOrphanKeys(orphans, run);
  run.result.orphansDeleted = deleted;
  if (!finished) progress.orphans = cursor || null;
}

/** The upload-session and bucket arms; each arm's error is one failure line, never a skipped retention run. */
async function sweepRecordingStorage(
  run: StorageRun,
  progress: RetentionProgress,
): Promise<void> {
  if (!isR2Configured()) {
    run.result.storageSkipped = R2_SKIP;
    reportConfigSkip("expire-recordings", R2_SKIP);
    return;
  }
  const arms: Array<[string, () => Promise<void>]> = [
    ["expired uploads", () => reapExpiredUploads(run)],
    ["unverified uploads", () => verifyAbandonedUploads(run)],
    ["settled uploads", () => deleteSettledUploads(run)],
    ["bucket page", () => deleteRecordingOrphanPage(run, progress)],
  ];
  for (const [name, arm] of arms) {
    try {
      await arm();
    } catch (error) {
      run.failures.push(`${name}: ${errorText(error)}`);
    }
  }
}

async function expireRecordingsUnlocked(
  limit: number,
): Promise<ExpireRecordingsResult> {
  const now = new Date();
  const runDeadline = Date.now() + RUN_BUDGET_MS;
  const result: ExpireRecordingsResult = {
    success: true,
    scanned: 0,
    lapsed: 0,
    expired: 0,
    cleaned: 0,
    streamCopiesDeleted: 0,
    uploadsAborted: 0,
    uploadsVerified: 0,
    uploadsRejected: 0,
    uploadRowsDeleted: 0,
    orphanKeysListed: 0,
    orphansDeleted: 0,
    expiringNoticed: 0,
    orphanPageRefused: null,
    failed: 0,
    errors: [],
    checkpoint: null,
  };
  const saved = await readJobCheckpoint("expire-recordings");
  const progress: RetentionProgress = saved
    ? retentionProgressSchema.parse(JSON.parse(saved))
    : {
        due: null,
        lapsed: null,
        copies: null,
        orphans: null,
        expiring: null,
        refusedOrphanPages: [],
      };
  const failedIds: string[] = [];

  await expireLapsedCopies(now, result, failedIds, limit, progress);

  const due = await findDueRecordings(now, limit, result, progress, failedIds);
  reportScanSaturation(result.scanned, due.length, limit);
  const groups = new Map<string | null, string[]>();
  for (const candidate of due) {
    // A private booking on a host's plan is logged by the host, whose limit applied.
    const organizationId =
      candidate.organizationId ?? planOrgOf(candidate)?.organizationId ?? null;
    const ids = groups.get(organizationId) ?? [];
    ids.push(candidate.id);
    groups.set(organizationId, ids);
  }
  for (const [organizationId, ids] of groups) {
    try {
      result.expired += await expireGroup(organizationId, ids);
    } catch (error) {
      result.failed += ids.length;
      failedIds.push(...ids);
      result.errors.push(
        `org=${organizationId ?? "personal"}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  // Vendor failures from the asset purge report once per op for the run.
  const vendorFailures = createRunFailureReporter("stream");
  await cleanExpiredAssets(limit, result, failedIds, vendorFailures);
  vendorFailures.flush();
  await deleteTransferredStreamCopies(now, result, failedIds, limit, progress);

  const storageFailures: string[] = [];
  await sweepRecordingStorage(
    {
      now,
      limit,
      deadline: runDeadline,
      outOfTime: () => Date.now() >= runDeadline,
      result,
      failures: storageFailures,
    },
    progress,
  );
  result.failed += storageFailures.length;
  result.errors.push(...storageFailures);
  await warnExpiringRecordings(now, limit, result, progress, failedIds);
  result.checkpoint = JSON.stringify(progress);

  const unfinished = [
    failedIds.length > 0 ? `${failedIds.length} recording(s)` : null,
    storageFailures.length > 0
      ? `${storageFailures.length} upload or bucket object(s)`
      : null,
    result.orphanPageRefused ? "a refused bucket page" : null,
  ].filter((part) => part !== null);
  if (unfinished.length > 0) {
    result.success = false;
    // The run's one failure event: retention rows, upload sessions and the bucket page together.
    reportSentryMessage(
      `expire-recordings left ${unfinished.join(", ")} unfinished`,
      {
        subsystem: "stream",
        op: "expire-recordings",
        level: "warning",
        fingerprint: ["expire-recordings", "failures"],
        extra: {
          recordingIds: failedIds.slice(0, 100),
          errors: result.errors.slice(0, 20),
          storageErrors: storageFailures.slice(0, 20),
          orphanPageRefused: result.orphanPageRefused,
        },
      },
    );
  }
  streamLogger.info("expire-recordings finished", {
    scanned: result.scanned,
    lapsed: result.lapsed,
    expired: result.expired,
    cleaned: result.cleaned,
    streamCopiesDeleted: result.streamCopiesDeleted,
    uploadsAborted: result.uploadsAborted,
    uploadsVerified: result.uploadsVerified,
    uploadsRejected: result.uploadsRejected,
    uploadRowsDeleted: result.uploadRowsDeleted,
    orphansDeleted: result.orphansDeleted,
    expiringNoticed: result.expiringNoticed,
    orphanPageRefused: result.orphanPageRefused,
    failed: result.failed,
  });
  return result;
}

/**
 * Daily: expire lapsed copies and recordings past retention, delete their assets
 * and Stream's copies of transferred rows, then settle abandoned upload sessions
 * and delete one page of unnamed objects under `recordings/`.
 */
export async function expireRecordings(
  opts: { limit?: number } = {},
): Promise<ExpireRecordingsResult> {
  return withCronLock("expire-recordings", { failMode: "closed" }, () =>
    expireRecordingsUnlocked(
      Math.min(25, Math.max(1, opts.limit ?? DEFAULT_EXPIRE_LIMIT)),
    ),
  );
}
