/**
 * Keeps the digital products bucket equal to what the rows promise: deletes
 * the objects of versions superseded over 30 days ago or older than their
 * lineage's two newest (stamping purgedAt), retires and clears REJECTED and
 * abandoned PENDING uploads older than a day once any upload session is past its
 * window (aborting it first), aborts an erased creator's in-flight uploads the same way, and pages through the
 * bucket deleting objects older than a day that no row or live upload session names. It deletes
 * nothing from a page `orphanPageRefusal` refuses.
 */
import { MultipartUploadStatus } from "@prisma/client";

import prisma, { type Tx } from "@/lib/prisma";
import { goHref } from "@/lib/dashboard/go";
import { stageUploadClosedNotice } from "@/lib/storage/upload-closed-notice";
import { readJobCheckpoint, withCronLock } from "@/lib/cron/with-cron-lock";
import { reportConfigSkip, type ConfigSkip } from "@/lib/cron/config-skip";
import { reportSentryError } from "@/lib/observability/report";
import {
  abortR2MultipartUpload,
  deleteR2Object,
  listR2Keys,
} from "@/lib/storage/r2-client";
import {
  assembledInWindowWhere,
  claimExpiredProductAssetUploads,
  isExpiredLiveUpload,
  reconcileExpiredOpenUpload,
} from "@/lib/storage/multipart-upload";
import { orphanPageRefusal } from "@/lib/storage/orphan-page-guard";
import { DIGITAL_PRODUCT_KEY_PREFIX } from "@/lib/digital-products/constants";

const JOB = "reconcile-digital-product-storage";
const DAY_MS = 24 * 60 * 60_000;
const SUPERSEDED_KEEP_MS = 30 * DAY_MS;
const DEFAULT_LIMIT = 25;
/** One ListObjectsV2 page per run; the checkpoint resumes after its last key. */
const ORPHAN_PAGE_KEYS = 200;
const DELETE_CONCURRENCY = 10;
/** R2 read-backs of expired uploads start only this long into a run; the rest wait for the next. */
const READBACK_BUDGET_MS = 10_000;
/** Pages of possibly dead files one run reads, each past the files the ones before could not clear. */
const DEAD_UPLOAD_PAGES = 4;

/** `failed > 0` makes the run partial; a refused bucket page sets `success: false`, which fails it. */
export interface DigitalProductStorageSweepResult {
  supersededPurged: number;
  uploadsCleared: number;
  orphansDeleted: number;
  keysListed: number;
  failed: number;
  success?: false;
  /** Why this run's bucket page deleted nothing although it held unnamed old objects, and which page. */
  orphanPageRefused: string | null;
  /** The last key this run listed, or null once the bucket wrapped around. */
  checkpoint: string | null;
  skipped?: ConfigSkip;
}

async function deleteAll(
  bucket: string,
  keys: string[],
  failures: string[],
): Promise<Set<string>> {
  const deleted = new Set<string>();
  for (let i = 0; i < keys.length; i += DELETE_CONCURRENCY) {
    const chunk = keys.slice(i, i + DELETE_CONCURRENCY);
    const results = await Promise.all(
      chunk.map((key) =>
        deleteR2Object({ key, bucket }).catch((error: unknown) => ({
          success: false,
          error: error instanceof Error ? error.message : String(error),
        })),
      ),
    );
    results.forEach((res, j) => {
      if (res.success) deleted.add(chunk[j]);
      else failures.push(`${chunk[j]}: ${res.error ?? "delete failed"}`);
    });
  }
  return deleted;
}

/**
 * Delete the objects of SUPERSEDED versions and stamp purgedAt once R2
 * confirms; the row stays as download evidence. A failed delete stays for the sweep.
 */
export async function purgeSupersededObjects(
  bucket: string,
  rows: { id: string; storageKey: string }[],
  failures: string[],
  now: Date = new Date(),
): Promise<number> {
  if (rows.length === 0) return 0;
  const deleted = await deleteAll(
    bucket,
    rows.map((r) => r.storageKey),
    failures,
  );
  const ids = rows.filter((r) => deleted.has(r.storageKey)).map((r) => r.id);
  if (ids.length === 0) return 0;
  const stamped = await prisma.digitalProductAsset.updateMany({
    where: { id: { in: ids }, status: "SUPERSEDED", purgedAt: null },
    data: { purgedAt: now },
  });
  return stamped.count;
}

/** Unpurged versions superseded 30 days ago, or with two newer versions in their lineage. */
async function purgeSuperseded(
  bucket: string,
  limit: number,
  now: Date,
  failures: string[],
): Promise<number> {
  const cutoff = new Date(now.getTime() - SUPERSEDED_KEEP_MS);
  const rows = await prisma.$queryRaw<{ id: string; storageKey: string }[]>`
    SELECT a.id, a."storageKey" FROM "DigitalProductAsset" a
    WHERE a.status = 'SUPERSEDED' AND a."purgedAt" IS NULL
      AND (a."supersededAt" < ${cutoff} OR EXISTS (
        SELECT 1 FROM "DigitalProductAsset" b
        WHERE b."lineageId" = a."lineageId" AND b.version > a.version
          AND b.status IN ('VERIFIED', 'SUPERSEDED')
        OFFSET 1))
    ORDER BY a."supersededAt" ASC
    LIMIT ${limit}`;
  return purgeSupersededObjects(bucket, rows, failures, now);
}

/** Session states whose R2 upload may still hold parts; an ABORTED one may have failed its R2 abort. */
const UNFINISHED_UPLOAD = ["OPEN", "ASSEMBLED", "ABORTED"] as const;

type DeadUploadRow = {
  id: string;
  storageKey: string;
  status: string;
  originalName: string;
  product: {
    id: string;
    title: string;
    organizationId: string | null;
    expertProfile: { userId: string } | null;
  };
  multipartUpload:
    | (Parameters<typeof reconcileExpiredOpenUpload>[0] & {
        status: MultipartUploadStatus;
        expiresAt: Date;
        updatedAt: Date;
        uploadedById: string | null;
      })
    | null;
};

/**
 * Which selected files are dead in this run: no session (single-PUT), a session
 * already closed, or a live one this run claimed past its window. An expired OPEN
 * session is first aborted at R2 and read back: completed is promoted and kept, inconclusive
 * waits for the next run. Answers the dead files and the sessions whose R2 upload to abort.
 */
async function claimDeadFiles(
  rows: DeadUploadRow[],
  now: Date,
  deadline: number,
  failures: string[],
): Promise<{ dead: Set<string>; release: DeadUploadRow[] }> {
  const dead = new Set<string>();
  const release: DeadUploadRow[] = [];
  const candidates: DeadUploadRow[] = [];
  for (const row of rows) {
    const upload = row.multipartUpload;
    if (!upload) {
      dead.add(row.id);
    } else if (upload.status === MultipartUploadStatus.ABORTED) {
      dead.add(row.id);
      release.push(row);
    } else if (
      upload.status !== MultipartUploadStatus.OPEN &&
      upload.status !== MultipartUploadStatus.ASSEMBLED
    ) {
      dead.add(row.id);
    } else if (isExpiredLiveUpload(upload, now)) {
      candidates.push(row);
    }
  }
  const claimable: string[] = [];
  for (const row of candidates) {
    const upload = row.multipartUpload;
    if (upload?.status === MultipartUploadStatus.OPEN) {
      // Out of time: the rest wait for the next run.
      if (Date.now() >= deadline) continue;
      const check = await reconcileExpiredOpenUpload(upload, deadline);
      if (check.kind === "inconclusive") failures.push(check.failure);
      if (check.kind === "inconclusive" || check.kind === "completed") continue;
    }
    claimable.push(row.id);
  }
  const claimed = await claimExpiredProductAssetUploads(claimable, now);
  for (const row of candidates) {
    if (!claimed.has(row.id)) continue;
    dead.add(row.id);
    release.push(row);
  }
  return { dead, release };
}

/** Abort the R2 multipart upload of each claimed or ABORTED session; answers the files R2 has not confirmed. */
async function abortDeadMultipart(
  bucket: string,
  rows: DeadUploadRow[],
  failures: string[],
): Promise<Set<string>> {
  const held = new Set<string>();
  const live = rows.flatMap(({ id, multipartUpload: upload }) =>
    upload ? [{ id, upload }] : [],
  );
  for (let i = 0; i < live.length; i += DELETE_CONCURRENCY) {
    const chunk = live.slice(i, i + DELETE_CONCURRENCY);
    const results = await Promise.all(
      chunk.map(({ upload }) =>
        abortR2MultipartUpload({
          key: upload.storageKey,
          uploadId: upload.r2UploadId,
          bucket,
        }),
      ),
    );
    results.forEach((res, j) => {
      if (res.success) return;
      held.add(chunk[j].id);
      failures.push(`${chunk[j].id}: ${res.error ?? "multipart abort failed"}`);
    });
  }
  return held;
}

/**
 * Tell whoever started an abandoned product file upload: the session's uploader,
 * else the expert who owns the product. An organisation's single-PUT file names no uploader.
 */
async function stageAbandonedFileNotice(
  tx: Tx,
  row: DeadUploadRow,
): Promise<void> {
  const uploaderId =
    row.multipartUpload?.uploadedById ??
    row.product.expertProfile?.userId ??
    null;
  if (!uploaderId) return;
  const organizationId = row.product.organizationId;
  await stageUploadClosedNotice(tx, {
    uploaderId,
    entityId: row.id,
    fileName: row.originalName,
    target: row.product.title,
    outcome: "expired",
    dashboardUrl: organizationId
      ? `/dashboard/organization/${organizationId}/catalog/products/${row.product.id}`
      : goHref("expert", "products"),
    organizationId,
  });
}

/** The oldest files that may be dead, leaving out `unsettled`: ones an earlier page of this run could not clear. */
function findDeadUploadCandidates(
  limit: number,
  now: Date,
  unsettled: string[],
): Promise<DeadUploadRow[]> {
  const cutoff = new Date(now.getTime() - DAY_MS);
  // join-loading: allow webhook, job, sweep or post-commit notify read, not on a request path
  return prisma.digitalProductAsset.findMany({
    where: {
      ...(unsettled.length > 0 ? { id: { notIn: unsettled } } : {}),
      createdAt: { lt: cutoff },
      OR: [
        { status: "REJECTED" },
        {
          status: "PENDING",
          NOT: { multipartUpload: { is: assembledInWindowWhere(now) } },
        },
        {
          status: "SUPERSEDED",
          multipartUpload: { is: { status: { in: [...UNFINISHED_UPLOAD] } } },
        },
      ],
    },
    orderBy: { createdAt: "asc" },
    take: limit,
    select: {
      id: true,
      storageKey: true,
      status: true,
      originalName: true,
      product: {
        select: {
          id: true,
          title: true,
          organizationId: true,
          expertProfile: { select: { userId: true } },
        },
      },
      multipartUpload: {
        select: {
          id: true,
          uploadedById: true,
          purpose: true,
          storageKey: true,
          r2UploadId: true,
          status: true,
          sizeBytes: true,
          partSizeBytes: true,
          expiresAt: true,
          updatedAt: true,
        },
      },
    },
  });
}

/**
 * Clear the dead files among REJECTED, abandoned PENDING and erased creators'
 * SUPERSEDED ones: abort the claimed upload in R2, retire PENDING to REJECTED by
 * CAS before any object delete, and remove a REJECTED row (with its session) only
 * once R2 confirms the abort and the delete. A file whose session was not claimed is
 * left untouched. An erased creator's SUPERSEDED file loses only its session; its object is the erasure purge's.
 * A full page with files it could not clear is followed by the next page without them, up to
 * `DEAD_UPLOAD_PAGES`, so files R2 cannot answer for never hold back the ones behind.
 */
async function clearDeadUploads(
  bucket: string,
  limit: number,
  now: Date,
  deadline: number,
  failures: string[],
): Promise<number> {
  const unsettled: string[] = [];
  let cleared = 0;
  let settled = 0;
  for (let page = 0; page < DEAD_UPLOAD_PAGES; page++) {
    const rows = await findDeadUploadCandidates(limit, now, unsettled);
    const result = await clearDeadUploadPage(
      bucket,
      rows,
      now,
      deadline,
      failures,
    );
    cleared += result.cleared;
    settled += result.removed.size;
    // A file whose cleanup R2 has not confirmed stays for the next run, and out of this run's later pages.
    const left = rows.filter((r) => !result.removed.has(r.id)).map((r) => r.id);
    unsettled.push(...left);
    if (
      rows.length < limit ||
      left.length === 0 ||
      settled >= limit ||
      Date.now() >= deadline
    ) {
      break;
    }
  }
  return cleared;
}

async function clearDeadUploadPage(
  bucket: string,
  rows: DeadUploadRow[],
  now: Date,
  deadline: number,
  failures: string[],
): Promise<{ removed: Set<string>; cleared: number }> {
  const { dead, release } = await claimDeadFiles(rows, now, deadline, failures);
  const unaborted = await abortDeadMultipart(bucket, release, failures);
  const deadRows = rows.filter((r) => dead.has(r.id));
  const pending = deadRows.filter((r) => r.status === "PENDING");
  if (pending.length > 0) {
    await prisma.$transaction(async (tx) => {
      const retiredNow = await tx.digitalProductAsset.updateManyAndReturn({
        where: { id: { in: pending.map((r) => r.id) }, status: "PENDING" },
        data: { status: "REJECTED", rejectReason: "ABANDONED" },
        select: { id: true },
      });
      // Only the rows this CAS retired are told, so each file is told once.
      const told = new Set(retiredNow.map((r) => r.id));
      for (const row of pending) {
        if (told.has(row.id)) await stageAbandonedFileNotice(tx, row);
      }
    });
  }
  const retired = await prisma.digitalProductAsset.findMany({
    where: { id: { in: deadRows.map((r) => r.id) }, status: "REJECTED" },
    select: { id: true, storageKey: true },
  });
  const deleted = await deleteAll(
    bucket,
    retired.map((r) => r.storageKey),
    failures,
  );
  const ids = retired
    .filter((r) => deleted.has(r.storageKey) && !unaborted.has(r.id))
    .map((r) => r.id);
  const erased = deadRows
    .filter((r) => r.status === "SUPERSEDED" && !unaborted.has(r.id))
    .map((r) => r.id);
  const [assets, sessions] = await Promise.all([
    ids.length === 0
      ? { count: 0 }
      : prisma.digitalProductAsset.deleteMany({
          where: { id: { in: ids }, status: "REJECTED" },
        }),
    erased.length === 0
      ? { count: 0 }
      : prisma.multipartUpload.deleteMany({
          where: {
            purpose: "PRODUCT_ASSET",
            productAssetId: { in: erased },
            status: "ABORTED",
          },
        }),
  ]);
  return {
    removed: new Set([...ids, ...erased]),
    cleared: assets.count + sessions.count,
  };
}

/**
 * One checkpointed page of the bucket. A refused page is passed over, so the
 * pages behind it are still swept, and is judged again on the next pass.
 */
async function deleteOrphanPage(
  bucket: string,
  startAfter: string | null,
  now: Date,
  failures: string[],
): Promise<{
  deleted: number;
  listed: number;
  refused: string | null;
  checkpoint: string | null;
}> {
  const page = await listR2Keys({
    bucket,
    prefix: DIGITAL_PRODUCT_KEY_PREFIX,
    maxKeys: ORPHAN_PAGE_KEYS,
    ...(startAfter ? { startAfter } : {}),
  });
  const old = page.objects.filter(
    (o) => o.lastModified && now.getTime() - o.lastModified.getTime() > DAY_MS,
  );
  const keys = page.objects.map((o) => o.key);
  // A live upload session names its key as well as its asset row does.
  const [known, uploading] = old.length
    ? await Promise.all([
        prisma.digitalProductAsset.findMany({
          where: { storageKey: { in: keys } },
          select: { storageKey: true },
        }),
        prisma.multipartUpload.findMany({
          where: {
            purpose: "PRODUCT_ASSET",
            status: { in: ["OPEN", "ASSEMBLED"] },
            storageKey: { in: keys },
          },
          select: { storageKey: true },
        }),
      ])
    : [[], []];
  const knownKeys = new Set([...known, ...uploading].map((k) => k.storageKey));
  const orphans = old.map((o) => o.key).filter((k) => !knownKeys.has(k));
  // The majority is judged over the old keys, so new uploads cannot dilute it.
  const refusal = orphanPageRefusal(
    { keys: old.length, named: knownKeys.size, orphans: orphans.length },
    "old keys",
  );
  const where = startAfter ? `listed after ${startAfter}` : "the first page";
  const deleted = await deleteAll(bucket, refusal ? [] : orphans, failures);
  return {
    deleted: deleted.size,
    listed: page.objects.length,
    refused: refusal && `${refusal} (${where})`,
    checkpoint: page.truncated ? (page.keys.at(-1) ?? null) : null,
  };
}

export async function reconcileDigitalProductStorage(
  opts: { limit?: number } = {},
): Promise<DigitalProductStorageSweepResult> {
  const bucket = process.env.R2_DIGITAL_PRODUCTS_BUCKET?.trim();
  if (!bucket) {
    const skipped: ConfigSkip = "R2_DIGITAL_PRODUCTS_BUCKET not configured";
    reportConfigSkip(JOB, skipped);
    return {
      supersededPurged: 0,
      uploadsCleared: 0,
      orphansDeleted: 0,
      keysListed: 0,
      failed: 0,
      orphanPageRefused: null,
      checkpoint: null,
      skipped,
    };
  }
  const limit = opts.limit ?? DEFAULT_LIMIT;
  // Fail-closed: two overlapping runs would race their deletes against commits.
  return withCronLock(
    "reconcile-digital-product-storage",
    { failMode: "closed" },
    async () => {
      const now = new Date();
      const deadline = Date.now() + READBACK_BUDGET_MS;
      const failures: string[] = [];
      const supersededPurged = await purgeSuperseded(
        bucket,
        limit,
        now,
        failures,
      );
      const uploadsCleared = await clearDeadUploads(
        bucket,
        limit,
        now,
        deadline,
        failures,
      );
      const orphans = await deleteOrphanPage(
        bucket,
        await readJobCheckpoint(JOB),
        now,
        failures,
      );
      const problems = [
        failures.length > 0 ? `${failures.length} deletes failed` : null,
        orphans.refused ? "a refused bucket page" : null,
      ].filter((problem) => problem !== null);
      if (problems.length > 0) {
        // One Sentry event per run, never per object.
        reportSentryError(new Error(`${JOB}: ${problems.join(", ")}`), {
          subsystem: "storage",
          op: JOB,
          fingerprint: [JOB],
          extra: {
            sample: failures.slice(0, 10),
            orphanPageRefused: orphans.refused,
          },
        });
      }
      return {
        supersededPurged,
        uploadsCleared,
        orphansDeleted: orphans.deleted,
        keysListed: orphans.listed,
        failed: failures.length,
        ...(orphans.refused ? { success: false as const } : {}),
        orphanPageRefused: orphans.refused,
        checkpoint: orphans.checkpoint,
      };
    },
  );
}
