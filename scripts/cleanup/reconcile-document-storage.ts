/**
 * Document Storage Reconciliation - Core Logic
 *
 * Reconciles document records in database with files in Supabase storage.
 * - Finds orphaned files (in storage but not in DB)
 * - Finds missing files (in DB but not in storage)
 * - Deletes orphaned files after grace period
 *
 * This catches cases where:
 * - File uploaded but DB record creation failed
 * - DB record created but file upload failed
 * - File manually deleted from storage
 * - System errors during upload/delete operations
 *
 * The public image buckets get an orphan sweep of their own, guarded so a
 * resolver fault can never empty a bucket (see `planImageBucketSweep`), the
 * private `upload-staging` bucket is emptied of uploads older than a day, and
 * the folders of users erased in the last two days are purged again.
 *
 * Registered as `reconcile-document-storage` in lib/cron/cleanup-registry.ts.
 */

import prisma from "../../lib/prisma";
import { createClient, SupabaseClient } from "@supabase/supabase-js";
import { withCronLock, LONG_JOB_TTL_MS } from "@/lib/cron/with-cron-lock";
import { DOCUMENT_DELETE_GRACE_DAYS } from "@/lib/documents/document-dates";
import { purgeProfileFolders } from "@/lib/compliance/erasure/profile-files";
import {
  reportSentryError,
  reportSentryMessage,
} from "@/lib/observability/report";
import { UPLOAD_STAGING_BUCKET } from "@/lib/storage/bucket-policies";
import {
  IMAGE_BUCKETS,
  type ImageBucket,
} from "@/lib/storage/image-upload-policy";
import { storagePathFromPublicUrl } from "@/lib/storage/public-object-url";
import { removeObjects } from "@/lib/supabase-storage-core";

// Grace period before deleting orphaned files (days)
const ORPHAN_GRACE_PERIOD_DAYS = 7;
const PENDING_ATTACHMENT_PROTECTION_MS = 86_400_000;
const STAGING_MAX_AGE_MS = 86_400_000;
const STAGING_DELETES_PER_RUN = 500;
/** Longer than one run interval (daily) plus a signed upload link's life (2 h), so some run starts after every erased user's links expire. */
const ERASURE_REPURGE_WINDOW_MS = 48 * 60 * 60 * 1000;
/** Erasures are processed one by one from the staff queue; 25 a run is far above two days of them. */
const ERASURE_REPURGES_PER_RUN = 25;

// Buckets to check
const BUCKETS_TO_CHECK = ["documents", "support-attachments"];

export interface DocumentReconciliationResult {
  success: boolean;
  orphanedFilesFound: number;
  orphanedFilesDeleted: number;
  missingFilesFound: number;
  missingFilesMarked: number;
  imageBuckets: ImageBucketSweepResult[];
  uploadStaging: StagingSweepResult;
  erasureRepurge: ErasureRepurgeResult;
  errors: string[];
  timestamp: string;
}

export interface ErasureRepurgeResult {
  /** Users erased inside the window, at most the per-run cap. */
  listed: number;
  purged: number;
  failed: number;
}

export interface StagingSweepResult {
  listed: number;
  deleted: number;
  /** Why staged objects were left behind, when a failure stopped the arm. */
  refused: string | null;
}

export interface ImageBucketSweepResult {
  bucket: ImageBucket;
  listed: number;
  referenced: number;
  /** Stored values that name no object in this bucket (an external URL, say); they protect nothing. */
  unparseableReferences: number;
  deleted: number;
  /** Why nothing was deleted in this bucket, when a guard or a failure stopped it. */
  refused: string | null;
}

interface OrphanedFile {
  bucket: string;
  path: string;
  name: string;
  createdAt?: Date;
}

/**
 * Get Supabase admin client for storage operations
 */
function getSupabaseAdmin(): SupabaseClient | null {
  const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const supabaseServiceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;

  if (!supabaseUrl || !supabaseServiceKey) {
    console.warn("Supabase credentials not configured for admin operations");
    return null;
  }

  return createClient(supabaseUrl, supabaseServiceKey);
}

interface StorageFileEntry {
  path: string;
  name: string;
  createdAt?: Date;
}

async function collectEntriesFromBatch(
  supabase: SupabaseClient,
  bucket: string,
  basePath: string,
  batch: Array<{
    name: string;
    metadata?: unknown;
    created_at?: string | null;
  }>,
): Promise<StorageFileEntry[]> {
  const collected: StorageFileEntry[] = [];
  for (const item of batch) {
    const itemPath = basePath ? `${basePath}/${item.name}` : item.name;
    if (!item.metadata) {
      const subFiles = await listAllFilesInBucket(supabase, bucket, itemPath);
      collected.push(...subFiles);
    } else {
      collected.push({
        path: itemPath,
        name: item.name,
        createdAt: item.created_at ? new Date(item.created_at) : undefined,
      });
    }
  }
  return collected;
}

/**
 * Recursively list all files in a bucket path. Throws on any listing error so a
 * partial listing is never treated as the bucket's full contents.
 */
async function listAllFilesInBucket(
  supabase: SupabaseClient,
  bucket: string,
  path = "",
): Promise<StorageFileEntry[]> {
  const allFiles: StorageFileEntry[] = [];
  const PAGE_LIMIT = 1000;
  let offset = 0;

  while (true) {
    const { data: items, error } = await supabase.storage
      .from(bucket)
      .list(path, { limit: PAGE_LIMIT, offset });
    if (error) {
      console.error(`Error listing files in ${bucket}/${path}:`, error);
      throw error;
    }

    const batch = items ?? [];
    const pageEntries = await collectEntriesFromBatch(
      supabase,
      bucket,
      path,
      batch,
    );
    allFiles.push(...pageEntries);

    if (batch.length < PAGE_LIMIT) {
      break;
    }
    offset += PAGE_LIMIT;
  }

  return allFiles;
}

/** Objects in `bucket` that no active or within-grace-window DB row points at. */
async function findOrphanedFiles(
  supabase: SupabaseClient,
  bucket: string,
  loadDbPaths: () => Promise<Set<string>>,
): Promise<OrphanedFile[]> {
  console.log(`\n🔍 Checking ${bucket} bucket...`);

  const storageFiles = await listAllFilesInBucket(supabase, bucket);
  console.log(`   Found ${storageFiles.length} files in storage`);
  if (storageFiles.length === 0) return [];

  const dbPaths = await loadDbPaths();
  console.log(`   Found ${dbPaths.size} referenced paths in DB`);

  const orphanedFiles = storageFiles
    .filter((file) => !dbPaths.has(file.path))
    .map((file) => ({ bucket, ...file }));
  console.log(`   Found ${orphanedFiles.length} orphaned files`);
  return orphanedFiles;
}

/** Tombstoned rows keep their objects until the purge's grace window ends. */
const SOFT_DELETE_RETENTION_MS =
  DOCUMENT_DELETE_GRACE_DAYS * 24 * 60 * 60 * 1000;

/** The documents bucket holds appointment documents, plan materials, verification documents and certificate files. */
async function documentsBucketPaths(): Promise<Set<string>> {
  const retentionCutoff = new Date(Date.now() - SOFT_DELETE_RETENTION_MS);
  const [appointmentDocs, planMaterials, verificationDocs, certificates] =
    await Promise.all([
      prisma.appointmentDocument.findMany({
        where: {
          OR: [{ deletedAt: null }, { deletedAt: { gte: retentionCutoff } }],
        },
        select: { storagePath: true },
      }),
      prisma.planMaterial.findMany({ select: { storagePath: true } }),
      prisma.profileVerificationDocument.findMany({
        select: { storagePath: true },
      }),
      prisma.certification.findMany({
        where: { fileStoragePath: { not: null } },
        select: { fileStoragePath: true },
      }),
    ]);
  return new Set([
    ...[...appointmentDocs, ...planMaterials, ...verificationDocs].map(
      (row) => row.storagePath,
    ),
    ...certificates.flatMap((row) =>
      row.fileStoragePath ? [row.fileStoragePath] : [],
    ),
  ]);
}

async function supportAttachmentPaths(): Promise<Set<string>> {
  const rows = await prisma.supportCaseAttachment.findMany({
    where: {
      // A deleted row no longer protects its object, so a failed purge or erasure removal is swept as an orphan.
      OR: [
        { completedAt: { not: null }, deletedAt: null },
        {
          completedAt: null,
          deletedAt: null,
          createdAt: {
            gte: new Date(Date.now() - PENDING_ATTACHMENT_PROTECTION_MS),
          },
        },
      ],
    },
    select: { storagePath: true },
  });
  return new Set(rows.map((row) => row.storagePath));
}

/** The documents-bucket tables that carry a missing-object flag. */
type FlaggedTable = "appointmentDocument" | "planMaterial";

interface MissingFile {
  table: FlaggedTable;
  id: string;
  storagePath: string;
  isStorageMissing: boolean;
}

interface RecoveredFile {
  table: FlaggedTable;
  id: string;
}

async function findMissingFiles(
  supabase: SupabaseClient,
): Promise<{ missingFiles: MissingFile[]; recovered: RecoveredFile[] }> {
  const missingFiles: MissingFile[] = [];
  const recovered: RecoveredFile[] = [];

  console.log("\n🔍 Checking for missing files...");

  const flagged = { id: true, storagePath: true, isStorageMissing: true };
  const [storageFiles, dbDocuments, dbMaterials] = await Promise.all([
    listAllFilesInBucket(supabase, "documents"),
    prisma.appointmentDocument.findMany({
      where: { deletedAt: null },
      select: flagged,
    }),
    prisma.planMaterial.findMany({ select: flagged }),
  ]);
  const storagePaths = new Set(storageFiles.map((f) => f.path));
  const records = [
    ...dbDocuments.map((row) => ({
      table: "appointmentDocument" as const,
      row,
    })),
    ...dbMaterials.map((row) => ({ table: "planMaterial" as const, row })),
  ];

  console.log(`   Checking ${records.length} document records...`);

  for (const { table, row } of records) {
    const present = storagePaths.has(row.storagePath);
    if (present) {
      if (row.isStorageMissing) recovered.push({ table, id: row.id });
    } else {
      missingFiles.push({
        table,
        id: row.id,
        storagePath: row.storagePath,
        isStorageMissing: row.isStorageMissing,
      });
    }
  }

  console.log(`   Found ${missingFiles.length} missing files`);
  return { missingFiles, recovered };
}

async function setMissingFlag(
  table: FlaggedTable,
  ids: string[],
  missing: boolean,
): Promise<void> {
  if (ids.length === 0) return;
  const args = {
    where: { id: { in: ids } },
    data: missing
      ? { isStorageMissing: true, missingDetectedAt: new Date() }
      : { isStorageMissing: false, missingDetectedAt: null },
  };
  if (table === "appointmentDocument") {
    await prisma.appointmentDocument.updateMany(args);
  } else {
    await prisma.planMaterial.updateMany(args);
  }
}

/**
 * Batch-flag newly missing storage rows and clear the flag on recovered rows.
 */
async function persistMissingState(
  missingFiles: MissingFile[],
  recovered: RecoveredFile[],
): Promise<number> {
  const newlyMissing = missingFiles.filter((doc) => !doc.isStorageMissing);
  const tables: FlaggedTable[] = ["appointmentDocument", "planMaterial"];
  for (const table of tables) {
    await setMissingFlag(
      table,
      newlyMissing.filter((f) => f.table === table).map((f) => f.id),
      true,
    );
    await setMissingFlag(
      table,
      recovered.filter((f) => f.table === table).map((f) => f.id),
      false,
    );
  }
  if (recovered.length > 0) {
    console.log(
      `   ♻️ Cleared missing flag on ${recovered.length} recovered files`,
    );
  }

  return newlyMissing.length;
}

/** Claims expired pending rows before deletion; tombstones cannot be finalised. */
async function claimSupportOrphanPaths(paths: string[]): Promise<string[]> {
  const pendingWhere = {
    storagePath: { in: paths },
    completedAt: null,
    deletedAt: null,
    createdAt: {
      lt: new Date(Date.now() - PENDING_ATTACHMENT_PROTECTION_MS),
    },
  };
  const pending = await prisma.supportCaseAttachment.findMany({
    where: pendingWhere,
    select: { id: true },
  });
  if (pending.length > 0) {
    await prisma.supportCaseAttachment.updateMany({
      where: { ...pendingWhere, id: { in: pending.map((row) => row.id) } },
      data: { deletedAt: new Date() },
    });
  }
  // Paths are server-generated before upload; retained tombstones prevent reuse.
  const live = await prisma.supportCaseAttachment.findMany({
    where: { storagePath: { in: paths }, deletedAt: null },
    select: { storagePath: true },
  });
  const protectedPaths = new Set(live.map((row) => row.storagePath));
  return paths.filter((path) => !protectedPaths.has(path));
}

async function deleteOrphanedBucketPaths(
  supabase: SupabaseClient,
  bucket: string,
  paths: string[],
): Promise<{ deleted: number; notRemoved: number }> {
  const batchSize = 100;
  let deleted = 0;
  let notRemoved = 0;
  // Keep ownership claims and vendor removals sequential to bound storage pressure.
  for (let i = 0; i < paths.length; i += batchSize) {
    const candidates = paths.slice(i, i + batchSize);
    const batch =
      bucket === "support-attachments"
        ? await claimSupportOrphanPaths(candidates)
        : candidates;
    if (batch.length === 0) continue;
    const { data, error } = await supabase.storage.from(bucket).remove(batch);
    if (error) {
      console.error(`   Error deleting batch from ${bucket}:`, error);
    }
    const removed = error ? 0 : (data?.length ?? 0);
    deleted += removed;
    notRemoved += batch.length - removed;
  }
  return { deleted, notRemoved };
}

/**
 * Delete orphaned files older than grace period. Counts only what Storage
 * reports as removed; any shortfall is added to `errors` once per bucket.
 */
async function deleteOrphanedFiles(
  supabase: SupabaseClient,
  orphanedFiles: OrphanedFile[],
  errors: string[],
): Promise<number> {
  const graceDate = new Date(
    Date.now() - ORPHAN_GRACE_PERIOD_DAYS * 24 * 60 * 60 * 1000,
  );
  let deleted = 0;

  console.log(
    `\n🗑️ Deleting orphaned files older than ${ORPHAN_GRACE_PERIOD_DAYS} days...`,
  );

  // Group by bucket
  const byBucket = orphanedFiles.reduce(
    (acc, file) => {
      if (!acc[file.bucket]) acc[file.bucket] = [];
      acc[file.bucket].push(file);
      return acc;
    },
    {} as Record<string, OrphanedFile[]>,
  );

  for (const [bucket, files] of Object.entries(byBucket)) {
    const filesToDelete = files.filter(
      (f) => f.createdAt && f.createdAt < graceDate,
    );

    if (filesToDelete.length === 0) {
      console.log(`   No files to delete in ${bucket}`);
      continue;
    }

    console.log(`   Deleting ${filesToDelete.length} files from ${bucket}...`);

    const paths = filesToDelete.map((f) => f.path);

    const removed = await deleteOrphanedBucketPaths(supabase, bucket, paths);
    deleted += removed.deleted;
    const notRemoved = removed.notRemoved;
    if (notRemoved > 0) {
      errors.push(`${notRemoved} orphaned files in ${bucket} were not removed`);
    }
  }

  console.log(`   ✅ Deleted ${deleted} orphaned files`);
  return deleted;
}

// ---------------------------------------------------------------------------
// Public image buckets
// ---------------------------------------------------------------------------

/** The stored column values that may name an object in each public image bucket. */
async function storedImageValues(bucket: ImageBucket): Promise<string[]> {
  const notNull = { not: null } as const;
  switch (bucket) {
    case "profile-images": {
      const users = await prisma.user.findMany({
        where: { OR: [{ image: notNull }, { profileDisplayImage: notNull }] },
        select: { image: true, profileDisplayImage: true },
      });
      return users.flatMap((u) =>
        [u.image, u.profileDisplayImage].filter((v): v is string => !!v),
      );
    }
    case "plan-images": {
      const covered = {
        where: { imageUrl: notNull },
        select: { imageUrl: true },
      } as const;
      const [classes, webinars, consultations, subscriptions, products] =
        await Promise.all([
          prisma.classPlan.findMany(covered),
          prisma.webinarPlan.findMany(covered),
          prisma.consultationPlan.findMany(covered),
          prisma.subscriptionPlan.findMany(covered),
          prisma.digitalProduct.findMany({
            where: { coverImagePath: notNull },
            select: { coverImagePath: true },
          }),
        ]);
      return [
        ...[...classes, ...webinars, ...consultations, ...subscriptions].map(
          (p) => p.imageUrl,
        ),
        ...products.map((p) => p.coverImagePath),
      ].filter((v): v is string => !!v);
    }
    case "organization-images": {
      const profiles = await prisma.orgBrandingProfile.findMany({
        where: { OR: [{ logo: notNull }, { bannerImage: notNull }] },
        select: { logo: true, bannerImage: true },
      });
      return profiles.flatMap((p) =>
        [p.logo, p.bannerImage].filter((v): v is string => !!v),
      );
    }
    case "profile-media": {
      const profiles = await prisma.consultantProfile.findMany({
        where: {
          OR: [{ coverImagePath: notNull }, { videoIntroPath: notNull }],
        },
        select: { coverImagePath: true, videoIntroPath: true },
      });
      return profiles.flatMap((p) =>
        [p.coverImagePath, p.videoIntroPath].filter((v): v is string => !!v),
      );
    }
  }
}

/**
 * The object paths stored values name in `bucket`, parsed with the helper
 * that built them. A value that names nothing there is counted, never matched.
 */
export function resolveImageReferences(
  supabaseUrl: string,
  bucket: ImageBucket,
  values: readonly string[],
): { paths: Set<string>; unparseable: number } {
  const paths = new Set<string>();
  let unparseable = 0;
  for (const value of values) {
    const path = storagePathFromPublicUrl(supabaseUrl, bucket, value);
    if (path) paths.add(path);
    else unparseable++;
  }
  return { paths, unparseable };
}

export type ImageSweepPlan =
  { kind: "delete"; paths: string[] } | { kind: "refused"; reason: string };

/**
 * Deletes an object only when no row names it and it is older than the grace
 * period. Fails safe: a bucket whose references resolve to nothing while it
 * holds objects, or a run that would delete more than half of what it listed,
 * deletes nothing in that bucket.
 */
export function planImageBucketSweep(args: {
  bucket: ImageBucket;
  listed: readonly StorageFileEntry[];
  referenced: ReadonlySet<string>;
  now: Date;
}): ImageSweepPlan {
  const { bucket, listed, referenced } = args;
  if (listed.length === 0) return { kind: "delete", paths: [] };
  if (referenced.size === 0) {
    return {
      kind: "refused",
      reason: `${bucket}: no row names any of its ${listed.length} objects, so nothing was deleted`,
    };
  }
  const graceCutoff =
    args.now.getTime() - ORPHAN_GRACE_PERIOD_DAYS * 24 * 60 * 60 * 1000;
  const paths = listed
    .filter(
      (file) =>
        !referenced.has(file.path) &&
        file.createdAt !== undefined &&
        file.createdAt.getTime() < graceCutoff,
    )
    .map((file) => file.path);
  if (paths.length * 2 > listed.length) {
    return {
      kind: "refused",
      reason: `${bucket}: ${paths.length} of ${listed.length} objects look orphaned, more than half, so nothing was deleted`,
    };
  }
  return { kind: "delete", paths };
}

async function sweepImageBucket(
  supabase: SupabaseClient,
  bucket: ImageBucket,
): Promise<ImageBucketSweepResult> {
  const result: ImageBucketSweepResult = {
    bucket,
    listed: 0,
    referenced: 0,
    unparseableReferences: 0,
    deleted: 0,
    refused: null,
  };
  try {
    const listed = await listAllFilesInBucket(supabase, bucket);
    result.listed = listed.length;
    if (listed.length === 0) return result;
    const refs = resolveImageReferences(
      process.env.NEXT_PUBLIC_SUPABASE_URL ?? "",
      bucket,
      await storedImageValues(bucket),
    );
    result.referenced = refs.paths.size;
    result.unparseableReferences = refs.unparseable;

    const plan = planImageBucketSweep({
      bucket,
      listed,
      referenced: refs.paths,
      now: new Date(),
    });
    if (plan.kind === "refused") {
      result.refused = plan.reason;
      return result;
    }
    let notRemoved = 0;
    for (let i = 0; i < plan.paths.length; i += 100) {
      const batch = plan.paths.slice(i, i + 100);
      if (await removeObjects(bucket, batch)) result.deleted += batch.length;
      else notRemoved += batch.length;
    }
    if (notRemoved > 0) {
      result.refused = `${bucket}: ${notRemoved} orphaned objects were not confirmed removed`;
    }
  } catch (error) {
    result.refused = `${bucket}: sweep failed, nothing more deleted: ${error instanceof Error ? error.message : String(error)}`;
  }
  return result;
}

/** Sweeps each public image bucket; one Sentry event per run when any bucket was refused. */
async function sweepImageBuckets(
  supabase: SupabaseClient,
  errors: string[],
): Promise<ImageBucketSweepResult[]> {
  const results: ImageBucketSweepResult[] = [];
  for (const bucket of IMAGE_BUCKETS) {
    const result = await sweepImageBucket(supabase, bucket);
    console.log(
      `   ${bucket}: ${result.listed} listed, ${result.referenced} referenced, ${result.unparseableReferences} unparseable references, ${result.deleted} deleted`,
    );
    if (result.refused) errors.push(result.refused);
    results.push(result);
  }
  const refused = results.filter((r) => r.refused);
  if (refused.length > 0) {
    reportSentryMessage(
      "Public image orphan sweep deleted nothing in a bucket",
      {
        subsystem: "storage",
        op: "reconcile-document-storage.images",
        level: "warning",
        fingerprint: ["reconcile-document-storage", "image-buckets"],
        extra: { buckets: results },
      },
    );
  }
  return results;
}

// ---------------------------------------------------------------------------
// Upload staging
// ---------------------------------------------------------------------------

/** Staged objects older than a day, at most `cap`; nothing references a staged object. */
export function planStagingSweep(
  listed: readonly StorageFileEntry[],
  now: Date,
  cap: number,
): string[] {
  const cutoff = now.getTime() - STAGING_MAX_AGE_MS;
  return listed
    .filter(
      (file) =>
        file.createdAt !== undefined && file.createdAt.getTime() < cutoff,
    )
    .slice(0, cap)
    .map((file) => file.path);
}

/** A listing error that means the bucket has not been created yet. */
function bucketMissing(error: unknown): boolean {
  return error instanceof Error && /bucket not found/i.test(error.message);
}

/** Deletes stale staged uploads; one Sentry event per run when any were left behind. */
async function sweepUploadStaging(
  supabase: SupabaseClient,
  errors: string[],
): Promise<StagingSweepResult> {
  const result: StagingSweepResult = { listed: 0, deleted: 0, refused: null };
  try {
    const listed = await listAllFilesInBucket(supabase, UPLOAD_STAGING_BUCKET);
    result.listed = listed.length;
    const paths = planStagingSweep(listed, new Date(), STAGING_DELETES_PER_RUN);
    let notRemoved = 0;
    for (let i = 0; i < paths.length; i += 100) {
      const batch = paths.slice(i, i + 100);
      if (await removeObjects(UPLOAD_STAGING_BUCKET, batch)) {
        result.deleted += batch.length;
      } else {
        notRemoved += batch.length;
      }
    }
    if (notRemoved > 0) {
      result.refused = `${UPLOAD_STAGING_BUCKET}: ${notRemoved} stale staged objects were not confirmed removed`;
    }
  } catch (error) {
    // Nothing has been staged before the first upload creates the bucket.
    if (bucketMissing(error)) return result;
    result.refused = `${UPLOAD_STAGING_BUCKET}: sweep failed, nothing more deleted: ${error instanceof Error ? error.message : String(error)}`;
  }
  console.log(
    `   ${UPLOAD_STAGING_BUCKET}: ${result.listed} listed, ${result.deleted} deleted`,
  );
  if (result.refused) {
    errors.push(result.refused);
    reportSentryMessage("Upload staging sweep left stale objects behind", {
      subsystem: "storage",
      op: "reconcile-document-storage.staging",
      level: "warning",
      fingerprint: ["reconcile-document-storage", "upload-staging"],
      extra: { staging: result },
    });
  }
  return result;
}

// ---------------------------------------------------------------------------
// Erasure re-purge
// ---------------------------------------------------------------------------

/**
 * Purges the folders of users erased inside the window again, so an upload
 * whose signed link outlived erasure's purge is removed. One Sentry event per run.
 */
export async function repurgeRecentlyErased(
  now: Date,
  errors: string[],
): Promise<ErasureRepurgeResult> {
  const result: ErasureRepurgeResult = { listed: 0, purged: 0, failed: 0 };
  let users: { id: string }[];
  try {
    users = await prisma.user.findMany({
      where: {
        erasedAt: { gte: new Date(now.getTime() - ERASURE_REPURGE_WINDOW_MS) },
      },
      orderBy: { erasedAt: "asc" },
      take: ERASURE_REPURGES_PER_RUN,
      select: { id: true },
    });
  } catch (error) {
    errors.push("erasure re-purge: erased users not read");
    reportSentryError(error, {
      subsystem: "compliance",
      op: "reconcile-document-storage.erasure-repurge",
    });
    return result;
  }
  result.listed = users.length;
  const failedUsers: string[] = [];
  let firstError: unknown;
  for (const user of users) {
    let failures: string[];
    try {
      const purge = await purgeProfileFolders(prisma, user.id);
      failures = purge.failures;
      firstError ??= purge.errors[0];
    } catch (error) {
      failures = ["profile_files: purge threw"];
      firstError ??= error;
    }
    if (failures.length === 0) result.purged += 1;
    else failedUsers.push(user.id);
  }
  result.failed = failedUsers.length;
  console.log(
    `   ${result.listed} erased users, ${result.purged} purged, ${result.failed} failed`,
  );
  if (failedUsers.length > 0) {
    errors.push(
      `erasure re-purge: ${failedUsers.length} users' folders not confirmed deleted`,
    );
    reportSentryError(
      firstError ?? new Error("Erased users' folders not confirmed deleted"),
      {
        subsystem: "compliance",
        op: "reconcile-document-storage.erasure-repurge",
        extra: { failedUsers },
      },
    );
  }
  return result;
}

/** Reconcile Supabase storage buckets against active and retention-protected DB rows under a single Postgres lease. */
export async function reconcileDocumentStorage(): Promise<DocumentReconciliationResult> {
  return withCronLock(
    "reconcile-document-storage",
    { failMode: "open", ttlMs: LONG_JOB_TTL_MS },
    () => reconcileDocumentStorageUnlocked(),
  );
}

async function reconcileDocumentStorageUnlocked(): Promise<DocumentReconciliationResult> {
  const errors: string[] = [];
  let orphanedFilesFound = 0;
  let orphanedFilesDeleted = 0;
  let missingFilesFound = 0;
  let missingFilesMarked = 0;
  let imageBuckets: ImageBucketSweepResult[] = [];
  let uploadStaging: StagingSweepResult = {
    listed: 0,
    deleted: 0,
    refused: null,
  };
  let erasureRepurge: ErasureRepurgeResult = {
    listed: 0,
    purged: 0,
    failed: 0,
  };

  console.log("📂 Starting document storage reconciliation...");
  console.log(`   Buckets to check: ${BUCKETS_TO_CHECK.join(", ")}`);
  console.log(`   Orphan grace period: ${ORPHAN_GRACE_PERIOD_DAYS} days`);

  const supabase = getSupabaseAdmin();
  if (!supabase) {
    errors.push(
      "Supabase admin client not available - cannot reconcile storage",
    );
    return {
      success: false,
      orphanedFilesFound,
      orphanedFilesDeleted,
      missingFilesFound,
      missingFilesMarked,
      imageBuckets,
      uploadStaging,
      erasureRepurge,
      errors,
      timestamp: new Date().toISOString(),
    };
  }

  // Probe storage health before proceeding so transient connectivity failures never delete files.
  try {
    const { error: probeError } = await supabase.storage
      .from("documents")
      .list("", { limit: 1 });
    if (probeError) {
      const msg = `Storage health probe failed: ${probeError.message}. Aborting to prevent false deletions.`;
      console.warn(`⚠️ ${msg}`);
      errors.push(msg);
      return {
        success: false,
        orphanedFilesFound,
        orphanedFilesDeleted,
        missingFilesFound,
        missingFilesMarked,
        imageBuckets,
        uploadStaging,
        erasureRepurge,
        errors,
        timestamp: new Date().toISOString(),
      };
    }
    console.log("   ✅ Storage health probe passed");
  } catch (probeErr) {
    const msg = `Storage unreachable: ${probeErr instanceof Error ? probeErr.message : String(probeErr)}. Aborting to prevent false deletions.`;
    console.warn(`⚠️ ${msg}`);
    errors.push(msg);
    return {
      success: false,
      orphanedFilesFound,
      orphanedFilesDeleted,
      missingFilesFound,
      missingFilesMarked,
      imageBuckets,
      uploadStaging,
      erasureRepurge,
      errors,
      timestamp: new Date().toISOString(),
    };
  }

  try {
    const orphanedDocuments = [
      ...(await findOrphanedFiles(supabase, "documents", documentsBucketPaths)),
      ...(await findOrphanedFiles(
        supabase,
        "support-attachments",
        supportAttachmentPaths,
      )),
    ];
    orphanedFilesFound = orphanedDocuments.length;

    if (orphanedDocuments.length > 0) {
      console.log("\n📋 Orphaned files:");
      orphanedDocuments.slice(0, 10).forEach((f) => {
        console.log(
          `   - ${f.bucket}/${f.path} (created: ${f.createdAt?.toISOString() || "unknown"})`,
        );
      });
      if (orphanedDocuments.length > 10) {
        console.log(`   ... and ${orphanedDocuments.length - 10} more`);
      }

      // Delete orphaned files older than grace period
      orphanedFilesDeleted = await deleteOrphanedFiles(
        supabase,
        orphanedDocuments,
        errors,
      );
    }

    // Find missing files (and rows whose file has returned)
    const { missingFiles: missingDocuments, recovered } =
      await findMissingFiles(supabase);
    missingFilesFound = missingDocuments.length;

    missingFilesMarked = await persistMissingState(missingDocuments, recovered);

    if (missingDocuments.length > 0) {
      console.log("\n⚠️ Missing files (in DB but not in storage):");
      missingDocuments.slice(0, 10).forEach((d) => {
        console.log(`   - ${d.id}: ${d.storagePath}`);
      });
      if (missingDocuments.length > 10) {
        console.log(`   ... and ${missingDocuments.length - 10} more`);
      }

      // Note: We don't automatically delete DB records for missing files
      // This should be handled manually or through a separate cleanup process
      console.log("\n   ℹ️ Missing file records should be reviewed manually");
    }
  } catch (error) {
    const msg = `Failed to reconcile document storage: ${error}`;
    console.error(`❌ ${msg}`);
    errors.push(msg);
  }

  console.log("\n🖼️ Sweeping public image buckets...");
  imageBuckets = await sweepImageBuckets(supabase, errors);

  console.log("\n🧹 Sweeping upload staging...");
  uploadStaging = await sweepUploadStaging(supabase, errors);

  console.log("\n🗑️ Re-purging recently erased users' folders...");
  erasureRepurge = await repurgeRecentlyErased(new Date(), errors);

  // Summary
  console.log("\n📊 Document Storage Reconciliation Summary:");
  console.log(`   Orphaned files found: ${orphanedFilesFound}`);
  console.log(`   Orphaned files deleted: ${orphanedFilesDeleted}`);
  console.log(`   Missing files found: ${missingFilesFound}`);
  console.log(`   Missing files newly marked: ${missingFilesMarked}`);

  if (missingFilesFound > 0) {
    console.log("\n⚠️ ACTION REQUIRED:");
    console.log("   Some DB records reference missing files!");
  }

  return {
    success: errors.length === 0,
    orphanedFilesFound,
    orphanedFilesDeleted,
    missingFilesFound,
    missingFilesMarked,
    imageBuckets,
    uploadStaging,
    erasureRepurge,
    errors,
    timestamp: new Date().toISOString(),
  };
}

/**
 * Disconnect from database - call this when done
 */
export async function disconnectDatabase(): Promise<void> {
  await prisma.$disconnect();
}
