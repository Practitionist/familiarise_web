import {
  MultipartUploadPurpose,
  MultipartUploadStatus,
  RecordingOrigin,
  RecordingRemovalReason,
  RecordingStatus,
  RecordingStorageType,
  type Prisma,
} from "@prisma/client";
import { z } from "zod";

import { bookingRefOf, type BookingRef } from "@/lib/data/booking-title";
import prisma, { type PrismaLike } from "@/lib/prisma";
import type { RetentionLabelDTO } from "@/lib/stream/recording-slots";
import { pageNumberSchema } from "./list-paging";
import {
  recordingRetentionLabels,
  type RecordingRetentionLabel,
} from "@/lib/stream/recording-retention";
import { MAX_TRANSFER_ATTEMPTS } from "@/lib/stream/recording-transfer-service";
import type { PersonLike } from "./person";

export const RECORDINGS_PAGE_SIZE = 50;
export const UPLOAD_SESSIONS_PAGE_SIZE = 50;

const DAY_MS = 24 * 60 * 60 * 1000;
/** A Stream copy expiring this soon, still not in our bucket, needs a person. */
export const COPY_EXPIRY_WARNING_MS = 3 * DAY_MS;
/** Two attempts short of the cap: the copy job is close to giving up. */
export const NEAR_ATTEMPT_CAP = MAX_TRANSFER_ATTEMPTS - 2;
/** Settled upload sessions stay on the page this long after their last change. */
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
const optionalEnum = <T extends Record<string, string>>(values: T) =>
  z.preprocess(first, z.nativeEnum(values).optional().catch(undefined));
const flag = z.preprocess(first, z.literal("1").optional().catch(undefined));

/** `?status`, `?storage`, `?origin` and `?attention=1`; an unknown value is no filter. */
export const recordingFiltersSchema = z
  .object({
    status: optionalEnum(RecordingStatus),
    storage: optionalEnum(RecordingStorageType),
    origin: optionalEnum(RecordingOrigin),
    attention: flag,
  })
  .transform((f) => ({ ...f, attention: f.attention === "1" }));
export type RecordingFilters = z.infer<typeof recordingFiltersSchema>;

/** Failed, a Stream copy lapsing within three days, or a copy near its attempt cap. */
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

export type RecordingAttention =
  "FAILED" | "COPY_EXPIRING" | "NEAR_ATTEMPT_CAP";

/** Why a row is in "needs attention"; the same three cases as `needsAttentionWhere`. */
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

export function recordingsWhere(
  filters: RecordingFilters,
  now: Date,
): Prisma.RecordingWhereInput {
  const and: Prisma.RecordingWhereInput[] = [];
  if (filters.status) and.push({ status: filters.status });
  if (filters.storage) and.push({ storageType: filters.storage });
  if (filters.origin) and.push({ origin: filters.origin });
  if (filters.attention) and.push(needsAttentionWhere(now));
  return and.length > 0 ? { AND: and } : {};
}

const PERSON = { id: true, name: true, email: true } as const;
const HOSTED_PLAN = {
  select: {
    title: true,
    consultantProfile: { select: { user: { select: PERSON } } },
  },
} as const;

/** The booking behind a session: its plan title, kind and the plan owner. */
const SESSION_BOOKING = {
  id: true,
  appointmentType: true,
  consultation: { select: { consultationPlan: HOSTED_PLAN } },
  subscription: { select: { subscriptionPlan: HOSTED_PLAN } },
  webinar: { select: { webinarPlan: HOSTED_PLAN } },
  class: { select: { classPlan: HOSTED_PLAN } },
  trial: {
    select: {
      subscriptionPlan: { select: { title: true } },
      consultantProfile: { select: { user: { select: PERSON } } },
    },
  },
} satisfies Prisma.AppointmentSelect;

// Metadata only: no object key, playback, thumbnail or preview column is read.
const RECORDING_SELECT = {
  id: true,
  status: true,
  storageType: true,
  origin: true,
  fileSize: true,
  durationInMinutes: true,
  recordedAt: true,
  transferAttempts: true,
  lastTransferError: true,
  streamUrlExpiresAt: true,
  transferredAt: true,
  removedAt: true,
  removalReason: true,
  organizationId: true,
  organization: { select: { name: true } },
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

type RecordingRow = Prisma.RecordingGetPayload<{
  select: typeof RECORDING_SELECT;
}>;
type SessionBooking = RecordingRow["meeting"]["occurrence"]["appointment"];

function hostOf(a: SessionBooking): PersonLike | null {
  const profile =
    a.consultation?.consultationPlan.consultantProfile ??
    a.subscription?.subscriptionPlan.consultantProfile ??
    a.trial?.consultantProfile ??
    a.webinar?.webinarPlan.consultantProfile ??
    a.class?.classPlan.consultantProfile;
  return profile?.user ?? null;
}

const URL_RX = /\b[a-z][a-z0-9+.-]*:\/\/\S+/gi;
const PATH_RX = /[\w.-]*[a-z][\w.-]*\/[\w./-]+/gi;

/** A stored error with every link and object path cut out, so no location reaches the page. */
export function redactLocations(text: string): string {
  return text.replace(URL_RX, "[link]").replace(PATH_RX, "[path]");
}

/** One recording as the back-office list shows it. */
export interface BackofficeRecording {
  id: string;
  session: BookingRef | null;
  sessionAt: Date;
  host: PersonLike | null;
  /** The tenant whose session this is; the page audits the read to it. */
  organizationId: string | null;
  organizationName: string | null;
  status: RecordingStatus;
  storageType: RecordingStorageType;
  origin: RecordingOrigin;
  sizeBytes: number | null;
  durationMinutes: number;
  transferAttempts: number;
  lastTransferError: string | null;
  /** When Stream deletes its copy; null once the file is in our bucket. */
  streamCopyExpiresAt: Date | null;
  keptUntil: RetentionLabelDTO | null;
  removedAt: Date | null;
  removalReason: RecordingRemovalReason | null;
  attention: RecordingAttention | null;
}

function toRetentionDTO(
  label: RecordingRetentionLabel | undefined,
): RetentionLabelDTO | null {
  if (!label) return null;
  return label.kind === "DATE"
    ? { kind: "DATE", until: label.until.toISOString() }
    : label;
}

/** One page of recordings, newest first, with the retention label the sweep would apply. */
export async function readRecordings(
  { filters, page }: { filters: RecordingFilters; page: number },
  now: Date = new Date(),
  db: Pick<PrismaLike, "recording"> = prisma,
): Promise<{ rows: BackofficeRecording[]; total: number; page: number }> {
  const where = recordingsWhere(filters, now);
  const [total, found] = await Promise.all([
    db.recording.count({ where }),
    db.recording.findMany({
      where,
      select: RECORDING_SELECT,
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      skip: (page - 1) * RECORDINGS_PAGE_SIZE,
      take: RECORDINGS_PAGE_SIZE,
      relationLoadStrategy: "join",
    }),
  ]);
  const labels = await recordingRetentionLabels(
    found.filter((r) => r.status !== RecordingStatus.EXPIRED).map((r) => r.id),
    now,
  );
  const rows = found.map((r): BackofficeRecording => {
    const { occurrence } = r.meeting;
    return {
      id: r.id,
      session: bookingRefOf(occurrence.appointment),
      sessionAt: occurrence.startsAt,
      host: hostOf(occurrence.appointment),
      organizationId: r.organizationId ?? r.meeting.organizationId,
      organizationName: r.organization?.name ?? null,
      status: r.status,
      storageType: r.storageType,
      origin: r.origin,
      sizeBytes: r.fileSize,
      durationMinutes: r.durationInMinutes,
      transferAttempts: r.transferAttempts,
      lastTransferError: r.lastTransferError
        ? redactLocations(r.lastTransferError)
        : null,
      streamCopyExpiresAt:
        r.storageType === RecordingStorageType.STREAM_S3
          ? r.streamUrlExpiresAt
          : null,
      keptUntil: toRetentionDTO(labels.get(r.id)),
      removedAt: r.removedAt,
      removalReason: r.removalReason,
      attention: recordingAttention(r, now),
    };
  });
  return { rows, total, page };
}

// No object key or provider upload id is read.
const UPLOAD_SELECT = {
  id: true,
  purpose: true,
  status: true,
  sizeBytes: true,
  originalName: true,
  rejectReason: true,
  expiresAt: true,
  createdAt: true,
  uploadedBy: { select: PERSON },
  occurrence: { select: { appointment: { select: { organizationId: true } } } },
  productAsset: { select: { product: { select: { organizationId: true } } } },
} satisfies Prisma.MultipartUploadSelect;

const pageParam = z.preprocess(first, pageNumberSchema);

/** `?purpose`, `?livePage` and `?settledPage`; an unknown purpose is no filter and a bad page is page 1. */
export const uploadListParamsSchema = z.object({
  purpose: optionalEnum(MultipartUploadPurpose),
  livePage: pageParam,
  settledPage: pageParam,
});
export type UploadListParams = z.infer<typeof uploadListParamsSchema>;

/** One upload session as the back-office list shows it. */
export interface BackofficeUploadSession {
  id: string;
  purpose: MultipartUploadPurpose;
  status: MultipartUploadStatus;
  sizeBytes: number;
  originalName: string;
  rejectReason: string | null;
  expiresAt: Date;
  createdAt: Date;
  uploader: PersonLike | null;
  /** The tenant whose session or product the upload is for; null for a consultant's own. */
  organizationId: string | null;
}

export interface UploadSessionPage {
  rows: BackofficeUploadSession[];
  total: number;
  page: number;
}

async function readUploadPage(
  db: Pick<PrismaLike, "multipartUpload">,
  where: Prisma.MultipartUploadWhereInput,
  orderBy: Prisma.MultipartUploadOrderByWithRelationInput[],
  page: number,
): Promise<UploadSessionPage> {
  const [total, found] = await Promise.all([
    db.multipartUpload.count({ where }),
    db.multipartUpload.findMany({
      where,
      select: UPLOAD_SELECT,
      orderBy,
      skip: (page - 1) * UPLOAD_SESSIONS_PAGE_SIZE,
      take: UPLOAD_SESSIONS_PAGE_SIZE,
      relationLoadStrategy: "join",
    }),
  ]);
  const rows = found.map(
    ({ uploadedBy, rejectReason, occurrence, productAsset, ...row }) => ({
      ...row,
      rejectReason: rejectReason ? redactLocations(rejectReason) : null,
      uploader: uploadedBy,
      organizationId:
        occurrence?.appointment.organizationId ??
        productAsset?.product.organizationId ??
        null,
    }),
  );
  return { rows, total, page };
}

/**
 * Live uploads oldest first, so no newer session hides one, and those settled
 * in the last 7 days the most recently settled first; each list paged on its own.
 */
export async function readUploadSessions(
  { purpose, livePage, settledPage }: UploadListParams,
  now: Date = new Date(),
  db: Pick<PrismaLike, "multipartUpload"> = prisma,
): Promise<{ live: UploadSessionPage; settled: UploadSessionPage }> {
  const ofPurpose = purpose ? { purpose } : {};
  const [live, settled] = await Promise.all([
    readUploadPage(
      db,
      { status: { in: LIVE_UPLOAD }, ...ofPurpose },
      [{ createdAt: "asc" }, { id: "asc" }],
      livePage,
    ),
    readUploadPage(
      db,
      {
        status: { notIn: LIVE_UPLOAD },
        updatedAt: { gte: new Date(now.getTime() - RECENT_UPLOAD_MS) },
        ...ofPurpose,
      },
      [{ updatedAt: "desc" }, { id: "desc" }],
      settledPage,
    ),
  ]);
  return { live, settled };
}
