import {
  MultipartUploadStatus,
  RecordingStatus,
  type Prisma,
} from "@prisma/client";
import { z } from "zod";

import { bookingRefOf } from "@/lib/data/booking-title";
import { searchWhere } from "@/lib/data/staff-appointment-filters";
import prisma, { type PrismaLike } from "@/lib/prisma";
import { MAX_TRANSFER_ATTEMPTS } from "@/lib/stream/recording-transfer-service";
import { pageNumberSchema } from "./list-paging";
import type { PersonLike } from "./person";
import {
  DEFAULT_RECORDING_TAB,
  RECORDING_TABS,
  RECORDINGS_PAGE_SIZE,
  type RecordingAttention,
  type RecordingList,
  type RecordingListRow,
} from "./recording-states";

const DAY_MS = 24 * 60 * 60 * 1000;
/** A copy on the video provider expiring this soon, still not in our storage, needs a person. */
export const COPY_EXPIRY_WARNING_MS = 3 * DAY_MS;
/** Two attempts short of the cap: the copy job is close to giving up. */
export const NEAR_ATTEMPT_CAP = MAX_TRANSFER_ATTEMPTS - 2;
/** Settled upload sessions stay on the list this long after their last change. */
const RECENT_UPLOAD_MS = 7 * DAY_MS;

const NOT_COPIED: RecordingStatus[] = [
  RecordingStatus.READY,
  RecordingStatus.TRANSFERRING,
];
const LIVE_UPLOAD: MultipartUploadStatus[] = [
  MultipartUploadStatus.OPEN,
  MultipartUploadStatus.ASSEMBLED,
];

const first = (value: unknown) => (Array.isArray(value) ? value[0] : value);

/** `?tab`, `?q` and `?page`: an unknown tab is the default, a bad page is page 1. */
export const recordingListQuerySchema = z.object({
  tab: z.preprocess(first, z.enum(RECORDING_TABS).catch(DEFAULT_RECORDING_TAB)),
  q: z.preprocess(first, z.string().trim().max(200).catch("")).optional(),
  page: z.preprocess(first, pageNumberSchema),
});
export type RecordingListQuery = z.infer<typeof recordingListQuerySchema>;

/**
 * The recordings an operator must act on: failed, a copy on the video provider
 * lapsing within three days, or a copy near its attempt cap. The Needs
 * attention tab lists exactly these.
 */
export function needsAttentionWhere(now: Date): Prisma.RecordingWhereInput {
  return {
    OR: [
      { status: RecordingStatus.FAILED },
      {
        status: { in: NOT_COPIED },
        streamUrlExpiresAt: {
          lte: new Date(now.getTime() + COPY_EXPIRY_WARNING_MS),
        },
      },
      {
        status: { in: NOT_COPIED },
        transferAttempts: { gte: NEAR_ATTEMPT_CAP },
      },
    ],
  };
}

/** Why a recording is in "needs attention"; the same three cases as `needsAttentionWhere`. */
export function recordingAttention(
  row: {
    status: RecordingStatus;
    streamUrlExpiresAt: Date | null;
    transferAttempts: number;
  },
  now: Date,
): RecordingAttention | null {
  if (row.status === RecordingStatus.FAILED) return "FAILED";
  if (!NOT_COPIED.includes(row.status)) return null;
  if (
    row.streamUrlExpiresAt &&
    row.streamUrlExpiresAt.getTime() <= now.getTime() + COPY_EXPIRY_WARNING_MS
  ) {
    return "COPY_EXPIRING";
  }
  return row.transferAttempts >= NEAR_ATTEMPT_CAP ? "NEAR_ATTEMPT_CAP" : null;
}

/** The upload sessions the list shows at all: live ones, and those settled in the last 7 days. */
export function listedUploadWhere(now: Date): Prisma.MultipartUploadWhereInput {
  return {
    OR: [
      { status: { in: LIVE_UPLOAD } },
      { updatedAt: { gte: new Date(now.getTime() - RECENT_UPLOAD_MS) } },
    ],
  };
}

/**
 * The uploads an operator must act on: a file rejected in the last 7 days, or
 * an upload still open past its deadline.
 */
export function uploadNeedsAttentionWhere(
  now: Date,
): Prisma.MultipartUploadWhereInput {
  return {
    OR: [
      {
        status: MultipartUploadStatus.REJECTED,
        updatedAt: { gte: new Date(now.getTime() - RECENT_UPLOAD_MS) },
      },
      { status: { in: LIVE_UPLOAD }, expiresAt: { lt: now } },
    ],
  };
}

/** Why an upload is in "needs attention"; the same two cases as `uploadNeedsAttentionWhere`. */
export function uploadAttention(
  row: { status: MultipartUploadStatus; expiresAt: Date; updatedAt: Date },
  now: Date,
): RecordingAttention | null {
  if (row.status === MultipartUploadStatus.REJECTED) {
    return row.updatedAt.getTime() >= now.getTime() - RECENT_UPLOAD_MS
      ? "UPLOAD_REJECTED"
      : null;
  }
  return LIVE_UPLOAD.includes(row.status) && row.expiresAt < now
    ? "UPLOAD_STALLED"
    : null;
}

const PERSON = { id: true, name: true, email: true } as const;
const HOSTED_PLAN = {
  select: {
    title: true,
    expertProfile: { select: { user: { select: PERSON } } },
  },
} as const;

/** The booking behind a session: its plan title, kind and the plan owner. */
const SESSION_BOOKING = {
  id: true,
  appointmentType: true,
  consultation: { select: { consultationPlan: HOSTED_PLAN } },
  mentorship: { select: { mentorshipPlan: HOSTED_PLAN } },
  webinar: { select: { webinarPlan: HOSTED_PLAN } },
  class: { select: { classPlan: HOSTED_PLAN } },
  trial: {
    select: {
      mentorshipPlan: { select: { title: true } },
      expertProfile: { select: { user: { select: PERSON } } },
    },
  },
} satisfies Prisma.AppointmentSelect;

type SessionBooking = Prisma.AppointmentGetPayload<{
  select: typeof SESSION_BOOKING;
}>;

function hostOf(a: SessionBooking): PersonLike | null {
  const profile =
    a.consultation?.consultationPlan.expertProfile ??
    a.mentorship?.mentorshipPlan.expertProfile ??
    a.trial?.expertProfile ??
    a.webinar?.webinarPlan.expertProfile ??
    a.class?.classPlan.expertProfile;
  return profile?.user ?? null;
}

const URL_RX = /\b[a-z][a-z0-9+.-]*:\/\/\S+/gi;
const PATH_RX = /[\w.-]*[a-z][\w.-]*\/[\w./-]+/gi;

/** A stored error with every link and object path cut out, so no location reaches the page. */
export function redactLocations(text: string): string {
  return text.replace(URL_RX, "[link]").replace(PATH_RX, "[path]");
}

// Metadata only: no object key, playback, thumbnail or preview column is read.
const RECORDING_SELECT = {
  id: true,
  status: true,
  recordedAt: true,
  transferAttempts: true,
  lastTransferError: true,
  streamUrlExpiresAt: true,
  removalReason: true,
  organizationId: true,
  meeting: {
    select: {
      organizationId: true,
      occurrence: {
        select: {
          startsAt: true,
          appointment: { select: SESSION_BOOKING },
        },
      },
    },
  },
} satisfies Prisma.RecordingSelect;

// No object key or provider upload id is read.
const UPLOAD_SELECT = {
  id: true,
  purpose: true,
  status: true,
  originalName: true,
  rejectReason: true,
  expiresAt: true,
  createdAt: true,
  updatedAt: true,
  uploadedBy: { select: PERSON },
  occurrence: {
    select: {
      startsAt: true,
      appointment: { select: { organizationId: true, ...SESSION_BOOKING } },
    },
  },
  productAsset: { select: { product: { select: { organizationId: true } } } },
} satisfies Prisma.MultipartUploadSelect;

type ListDb = Pick<PrismaLike, "recording" | "multipartUpload">;

/** A row and the tenant whose session or product it is, which the route audits the read to. */
export interface ListedRecording {
  row: RecordingListRow;
  organizationId: string | null;
}

const personOf = (p: PersonLike | null) =>
  p ? { id: p.id ?? null, name: p.name ?? null, email: p.email ?? null } : null;

async function readUploads(
  db: ListDb,
  where: Prisma.MultipartUploadWhereInput,
  skip: number,
  take: number,
  now: Date,
): Promise<ListedRecording[]> {
  const found = await db.multipartUpload.findMany({
    where,
    select: UPLOAD_SELECT,
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    skip,
    take,
    relationLoadStrategy: "join",
  });
  return found.map((u) => ({
    organizationId:
      u.occurrence?.appointment.organizationId ??
      u.productAsset?.product.organizationId ??
      null,
    row: {
      kind: "upload",
      id: u.id,
      status: u.status,
      purpose: u.purpose,
      fileName: u.originalName,
      session: bookingRefOf(u.occurrence?.appointment),
      sessionAt: u.occurrence?.startsAt.toISOString() ?? null,
      host: personOf(u.uploadedBy),
      recordedAt: u.createdAt.toISOString(),
      attention: uploadAttention(u, now),
      error: u.rejectReason ? redactLocations(u.rejectReason) : null,
    },
  }));
}

async function readRecordingRows(
  db: ListDb,
  where: Prisma.RecordingWhereInput,
  skip: number,
  take: number,
  now: Date,
): Promise<ListedRecording[]> {
  const found = await db.recording.findMany({
    where,
    select: RECORDING_SELECT,
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    skip,
    take,
    relationLoadStrategy: "join",
  });
  return found.map((r) => {
    const { occurrence } = r.meeting;
    return {
      organizationId: r.organizationId ?? r.meeting.organizationId,
      row: {
        kind: "recording",
        id: r.id,
        status: r.status,
        removalReason: r.removalReason,
        session: bookingRefOf(occurrence.appointment),
        sessionAt: occurrence.startsAt.toISOString(),
        host: personOf(hostOf(occurrence.appointment)),
        recordedAt: r.recordedAt?.toISOString() ?? null,
        attention: recordingAttention(r, now),
        error: r.lastTransferError
          ? redactLocations(r.lastTransferError)
          : null,
      },
    };
  });
}

/** Both lists' filters for one tab and search: a booking id, a session title or a person on the booking. */
function listWheres(
  { tab, q }: Pick<RecordingListQuery, "tab" | "q">,
  now: Date,
): {
  uploads: Prisma.MultipartUploadWhereInput;
  recordings: Prisma.RecordingWhereInput;
} {
  const booking = q ? searchWhere(q) : null;
  const attention = tab === "needs-attention";
  return {
    uploads: {
      AND: [
        listedUploadWhere(now),
        ...(attention ? [uploadNeedsAttentionWhere(now)] : []),
        // An upload for a product has no session, so a search never lists it.
        ...(booking ? [{ occurrence: { appointment: booking } }] : []),
      ],
    },
    recordings: {
      AND: [
        ...(attention ? [needsAttentionWhere(now)] : []),
        ...(booking
          ? [{ meeting: { occurrence: { appointment: booking } } }]
          : []),
      ],
    },
  };
}

/**
 * One page of the Recordings list as one table: upload sessions first, newest
 * first, then recordings, newest first. The page window runs across both.
 */
export async function readRecordingList(
  query: RecordingListQuery,
  now: Date = new Date(),
  db: ListDb = prisma,
): Promise<{ list: RecordingList; organizationIds: string[] }> {
  const where = listWheres(query, now);
  const offset = (query.page - 1) * RECORDINGS_PAGE_SIZE;
  const [uploadTotal, recordingTotal] = await Promise.all([
    db.multipartUpload.count({ where: where.uploads }),
    db.recording.count({ where: where.recordings }),
  ]);
  const uploads =
    offset < uploadTotal
      ? await readUploads(db, where.uploads, offset, RECORDINGS_PAGE_SIZE, now)
      : [];
  const room = RECORDINGS_PAGE_SIZE - uploads.length;
  const recordings =
    room > 0
      ? await readRecordingRows(
          db,
          where.recordings,
          Math.max(0, offset - uploadTotal),
          room,
          now,
        )
      : [];
  const listed = [...uploads, ...recordings];
  return {
    list: {
      rows: listed.map((l) => l.row),
      total: uploadTotal + recordingTotal,
      page: query.page,
      pageSize: RECORDINGS_PAGE_SIZE,
    },
    organizationIds: listed.flatMap((l) =>
      l.organizationId ? [l.organizationId] : [],
    ),
  };
}
