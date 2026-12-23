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
 * The `documents`, `support-attachments` and `blog-submissions` buckets delete a file its row records
 * as deleted, or in an erased person's folder; any other unnamed file only when
 * `orphanPageRefusal` allows it (see `planPrivateBucketSweep`).
 *
 * The public image buckets get an orphan sweep of their own, guarded so a
 * resolver fault can never empty a bucket (see `planImageBucketSweep`); an
 * erased owner's objects that the owner's own row no longer names go at any
 * age, outside those guards (see `erasedOwnerPaths`), and the private
 * `upload-staging` bucket is emptied of uploads older than a day.
 *
 * Registered as `reconcile-document-storage` in lib/cron/cleanup-registry.ts.
 */

import prisma from "../../lib/prisma";
import { createClient, SupabaseClient } from "@supabase/supabase-js";
import { withCronLock, LONG_JOB_TTL_MS } from "@/lib/cron/with-cron-lock";
import { DOCUMENT_DELETE_GRACE_DAYS } from "@/lib/documents/document-dates";
import { reportSentryMessage } from "@/lib/observability/report";
import {
  BLOG_SUBMISSIONS_BUCKET,
  UPLOAD_STAGING_BUCKET,
} from "@/lib/storage/bucket-policies";
import { orphanPageRefusal } from "@/lib/storage/orphan-page-guard";
import {
  IMAGE_BUCKETS,
  type ImageBucket,
} from "@/lib/storage/image-upload-policy";
import {
  profileFolderOwner,
  type ProfileFolderOwner,
} from "@/lib/storage/profile-folders";
import { storagePathFromPublicUrl } from "@/lib/storage/public-object-url";
import { removeObjects } from "@/lib/supabase-storage-core";
import { isId } from "@/schemas/common/id";

// Grace period before deleting orphaned files (days)
const ORPHAN_GRACE_PERIOD_DAYS = 7;
const PENDING_ATTACHMENT_PROTECTION_MS = 86_400_000;
const STAGING_MAX_AGE_MS = 86_400_000;
const STAGING_DELETES_PER_RUN = 500;

// Buckets to check
const BUCKETS_TO_CHECK = [
  "documents",
  "support-attachments",
  BLOG_SUBMISSIONS_BUCKET,
];

export interface DocumentReconciliationResult {
  success: boolean;
  orphanedFilesFound: number;
  orphanedFilesDeleted: number;
  missingFilesFound: number;
  missingFilesMarked: number;
  /** Why a private bucket's unnamed files were kept, one line per bucket. */
  privateBucketsRefused: string[];
  imageBuckets: ImageBucketSweepResult[];
  uploadStaging: StagingSweepResult;
  errors: string[];
  timestamp: string;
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
  /** Of `deleted`, the objects in an erased owner's folder, deleted at any age. */
  erasedOwnerDeleted: number;
  /** Why objects were left behind in this bucket, when a guard or a failure stopped either kind of deletion. */
  refused: string | null;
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

/**
 * Which files of a private bucket to delete, all past the grace period. A
 * released file, which the database records as deleted, goes. One no row knows
 * goes only when `orphanPageRefusal` allows it, judged without the released ones.
 */
export function planPrivateBucketSweep(args: {
  listed: readonly StorageFileEntry[];
  referenced: ReadonlySet<string>;
  released: ReadonlySet<string>;
  now: Date;
}): { paths: string[]; refused: string | null } {
  const { listed, referenced, released, now } = args;
  // A live row wins over a deleted one on the same path.
  const dead = (file: StorageFileEntry) =>
    released.has(file.path) && !referenced.has(file.path);
  const old = listed.filter((file) => pastGrace(file, now));
  const judged = old.filter((file) => !dead(file));
  const unknown = judged.filter((file) => !referenced.has(file.path));
  const refused = orphanPageRefusal(
    {
      keys: judged.length,
      named: listed.filter(
        (file) => referenced.has(file.path) || released.has(file.path),
      ).length,
      orphans: unknown.length,
    },
    "old files",
  );
  const paths = [...old.filter(dead), ...(refused ? [] : unknown)].map(
    (file) => file.path,
  );
  return { paths, refused };
}

/** Lists `bucket` and plans its sweep against the rows that name its files. */
async function planBucket(
  supabase: SupabaseClient,
  bucket: string,
  loadDbPaths: () => Promise<Set<string>>,
  loadReleased: (unnamed: string[]) => Promise<Set<string>>,
): Promise<{
  bucket: string;
  found: number;
  paths: string[];
  refused: string | null;
}> {
  console.log(`\n🔍 Checking ${bucket} bucket...`);

  const listed = await listAllFilesInBucket(supabase, bucket).catch(
    (error: unknown) => {
      // The first upload creates the blog bucket; every other listing failure stops the run.
      if (bucket === BLOG_SUBMISSIONS_BUCKET && bucketMissing(error)) return [];
      throw error;
    },
  );
  console.log(`   Found ${listed.length} files in storage`);
  if (listed.length === 0) {
    return { bucket, found: 0, paths: [], refused: null };
  }

  const referenced = await loadDbPaths();
  console.log(`   Found ${referenced.size} referenced paths in DB`);

  const unnamed = listed.filter((file) => !referenced.has(file.path));
  console.log(`   Found ${unnamed.length} orphaned files`);
  for (const file of unnamed.slice(0, 10)) {
    console.log(
      `   - ${bucket}/${file.path} (created: ${file.createdAt?.toISOString() || "unknown"})`,
    );
  }
  const released =
    unnamed.length > 0
      ? await loadReleased(unnamed.map((file) => file.path))
      : new Set<string>();
  const plan = planPrivateBucketSweep({
    listed,
    referenced,
    released,
    now: new Date(),
  });
  return { bucket, found: unnamed.length, ...plan };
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

async function blogSubmissionPaths(): Promise<Set<string>> {
  const rows = await prisma.blogSubmissionFile.findMany({
    select: { storagePath: true },
  });
  return new Set(rows.map((row) => row.storagePath));
}

/** Folders whose second part is the id of the user every file in them belongs to. */
const PERSONAL_FOLDERS = ["certifications", "verification", "articles"];

/** Files in an erased person's certification, verification or blog article folder. */
async function erasedPersonDocuments(paths: string[]): Promise<string[]> {
  const owners = new Map(
    paths.flatMap((path) => {
      const [folder, id] = path.split("/");
      const personal = PERSONAL_FOLDERS.includes(folder);
      return personal && id && isId(id) ? [[path, id] as const] : [];
    }),
  );
  if (owners.size === 0) return [];
  const rows = await prisma.user.findMany({
    where: {
      id: { in: [...new Set(owners.values())] },
      erasedAt: { not: null },
    },
    select: { id: true },
  });
  const erased = new Set(rows.map((row) => row.id));
  return [...owners].filter(([, id]) => erased.has(id)).map(([path]) => path);
}

/** The `paths` that `find` answers a row for, asked 100 at a time. */
async function pathsWithARow(
  paths: string[],
  find: (batch: string[]) => Promise<{ storagePath: string }[]>,
): Promise<string[]> {
  const found: string[] = [];
  for (let i = 0; i < paths.length; i += 100) {
    const rows = await find(paths.slice(i, i + 100));
    found.push(...rows.map((row) => row.storagePath));
  }
  return found;
}

/** Of `unnamed`, the files a session document row records as deleted, and an erased person's. */
async function releasedDocumentPaths(unnamed: string[]): Promise<Set<string>> {
  const tombstones = await pathsWithARow(unnamed, (batch) =>
    prisma.appointmentDocument.findMany({
      where: { storagePath: { in: batch } },
      select: { storagePath: true },
    }),
  );
  return new Set([...tombstones, ...(await erasedPersonDocuments(unnamed))]);
}

/** Of `unnamed`, the files whose attachment row was deleted or never confirmed. */
async function releasedSupportPaths(unnamed: string[]): Promise<Set<string>> {
  const released = await pathsWithARow(unnamed, (batch) =>
    prisma.supportCaseAttachment.findMany({
      where: { storagePath: { in: batch } },
      select: { storagePath: true },
    }),
  );
  return new Set(released);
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
    data: missing ? { isStorageMissing: true } : { isStorageMissing: false },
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
 * Delete one bucket's planned orphans. Counts only what Storage reports as
 * removed; any shortfall is added to `errors` once.
 */
async function deleteOrphanedFiles(
  supabase: SupabaseClient,
  bucket: string,
  paths: string[],
  errors: string[],
): Promise<number> {
  if (paths.length === 0) {
    console.log(`   No files to delete in ${bucket}`);
    return 0;
  }
  console.log(`   Deleting ${paths.length} files from ${bucket}...`);
  const { deleted, notRemoved } = await deleteOrphanedBucketPaths(
    supabase,
    bucket,
    paths,
  );
  if (notRemoved > 0) {
    errors.push(`${notRemoved} orphaned files in ${bucket} were not removed`);
  }
  console.log(`   ✅ Deleted ${deleted} orphaned files from ${bucket}`);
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
          prisma.mentorshipPlan.findMany(covered),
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
      const profiles = await prisma.expertProfile.findMany({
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

function pastGrace(file: StorageFileEntry, now: Date): boolean {
  const cutoff = now.getTime() - ORPHAN_GRACE_PERIOD_DAYS * 24 * 60 * 60 * 1000;
  return file.createdAt !== undefined && file.createdAt.getTime() < cutoff;
}

/** The stored values of each erased owner among `ids`, in one read of the owners' own rows. */
async function erasedOwnerValues(
  kind: ProfileFolderOwner["kind"],
  ids: string[],
): Promise<Map<string, string[]>> {
  const present = (values: (string | null)[]) =>
    values.filter((v): v is string => !!v);
  if (kind === "user") {
    const rows = await prisma.user.findMany({
      where: { id: { in: ids }, erasedAt: { not: null } },
      select: { id: true, image: true, profileDisplayImage: true },
    });
    return new Map(
      rows.map((r) => [r.id, present([r.image, r.profileDisplayImage])]),
    );
  }
  // ConsultantProfile survives erasure, so its user carries the erasure.
  const rows = await prisma.expertProfile.findMany({
    where: { id: { in: ids }, user: { erasedAt: { not: null } } },
    select: { id: true, coverImagePath: true, videoIntroPath: true },
  });
  return new Map(
    rows.map((r) => [r.id, present([r.coverImagePath, r.videoIntroPath])]),
  );
}

/**
 * The listed objects to delete at any age: in the folder of an erased owner
 * whose own columns name none of them. Reads only those owners, never the
 * bucket-wide references; an unresolvable folder or owner deletes nothing.
 */
async function erasedOwnerPaths(
  bucket: ImageBucket,
  listed: readonly StorageFileEntry[],
): Promise<Set<string>> {
  const byOwner = new Map<string, string[]>();
  let kind: ProfileFolderOwner["kind"] | null = null;
  for (const { path } of listed) {
    const owner = profileFolderOwner(bucket, path);
    if (!owner || !isId(owner.id)) continue;
    // A bucket's folders name one kind of owner.
    kind = owner.kind;
    byOwner.set(owner.id, [...(byOwner.get(owner.id) ?? []), path]);
  }
  if (!kind) return new Set();
  const values = await erasedOwnerValues(kind, [...byOwner.keys()]);
  const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL ?? "";
  const erased = new Set<string>();
  for (const [id, stored] of values) {
    const named = resolveImageReferences(supabaseUrl, bucket, stored).paths;
    for (const path of byOwner.get(id) ?? []) {
      if (!named.has(path)) erased.add(path);
    }
  }
  return erased;
}

/**
 * The ordinary orphans among the objects that are not erased-owner deletions:
 * unreferenced and older than the grace period. Fails safe: when no row names
 * anything while those objects exist, or when the orphans are more than half
 * of them, none is deleted.
 */
export function planImageBucketSweep(args: {
  bucket: ImageBucket;
  listed: readonly StorageFileEntry[];
  referenced: ReadonlySet<string>;
  erasedOwnerPaths: ReadonlySet<string>;
  now: Date;
}): ImageSweepPlan {
  const { bucket, referenced, now } = args;
  const rest = args.listed.filter(
    (file) => !args.erasedOwnerPaths.has(file.path),
  );
  if (rest.length === 0) return { kind: "delete", paths: [] };
  if (referenced.size === 0) {
    return {
      kind: "refused",
      reason: `${bucket}: no row names any of its ${rest.length} objects, so none of its orphans was deleted`,
    };
  }
  const paths = rest
    .filter((file) => !referenced.has(file.path) && pastGrace(file, now))
    .map((file) => file.path);
  if (paths.length * 2 > rest.length) {
    return {
      kind: "refused",
      reason: `${bucket}: ${paths.length} of ${rest.length} objects look orphaned, more than half, so none was deleted`,
    };
  }
  return { kind: "delete", paths };
}

/** Removes `paths` in batches; returns how many Storage confirmed and how many it did not. */
async function removeImagePaths(
  bucket: ImageBucket,
  paths: readonly string[],
): Promise<{ removed: number; notRemoved: number }> {
  let removed = 0;
  let notRemoved = 0;
  for (let i = 0; i < paths.length; i += 100) {
    const batch = paths.slice(i, i + 100);
    if (await removeObjects(bucket, batch)) removed += batch.length;
    else notRemoved += batch.length;
  }
  return { removed, notRemoved };
}

const failure = (error: unknown) =>
  error instanceof Error ? error.message : String(error);

/**
 * Erased owners' objects first, then the ordinary orphans, each with its own
 * read and its own failure: a refusal or failure in one leaves the other running.
 */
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
    erasedOwnerDeleted: 0,
    refused: null,
  };
  const refusals: string[] = [];
  let listed: StorageFileEntry[];
  try {
    listed = await listAllFilesInBucket(supabase, bucket);
  } catch (error) {
    // A bucket is created by its first upload, so before that it holds nothing.
    if (bucketMissing(error)) return result;
    result.refused = `${bucket}: listing failed, nothing deleted: ${failure(error)}`;
    return result;
  }
  result.listed = listed.length;
  if (listed.length === 0) return result;

  let erased = new Set<string>();
  try {
    erased = await erasedOwnerPaths(bucket, listed);
  } catch (error) {
    refusals.push(
      `${bucket}: owner read failed, no erased owner's object deleted: ${failure(error)}`,
    );
  }
  const erasedRemoval = await removeImagePaths(bucket, [...erased]);
  result.deleted += erasedRemoval.removed;
  result.erasedOwnerDeleted += erasedRemoval.removed;
  if (erasedRemoval.notRemoved > 0) {
    refusals.push(
      `${bucket}: ${erasedRemoval.notRemoved} erased owners' objects were not confirmed removed`,
    );
  }

  try {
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
      erasedOwnerPaths: erased,
      now: new Date(),
    });
    if (plan.kind === "refused") {
      refusals.push(plan.reason);
    } else {
      const { removed, notRemoved } = await removeImagePaths(
        bucket,
        plan.paths,
      );
      result.deleted += removed;
      if (notRemoved > 0) {
        refusals.push(
          `${bucket}: ${notRemoved} orphaned objects were not confirmed removed`,
        );
      }
    }
  } catch (error) {
    refusals.push(
      `${bucket}: orphan sweep failed, no orphan deleted: ${failure(error)}`,
    );
  }
  result.refused = refusals.length > 0 ? refusals.join("; ") : null;
  return result;
}

/** Sweeps each public image bucket; one Sentry event per run when any bucket left objects behind. */
async function sweepImageBuckets(
  supabase: SupabaseClient,
  errors: string[],
): Promise<ImageBucketSweepResult[]> {
  const results: ImageBucketSweepResult[] = [];
  for (const bucket of IMAGE_BUCKETS) {
    const result = await sweepImageBucket(supabase, bucket);
    console.log(
      `   ${bucket}: ${result.listed} listed, ${result.referenced} referenced, ${result.unparseableReferences} unparseable references, ${result.deleted} deleted (${result.erasedOwnerDeleted} of erased owners)`,
    );
    if (result.refused) errors.push(result.refused);
    results.push(result);
  }
  const refused = results.filter((r) => r.refused);
  if (refused.length > 0) {
    reportSentryMessage(
      "Public image orphan sweep left objects behind in a bucket",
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
  const privateBucketsRefused: string[] = [];
  let imageBuckets: ImageBucketSweepResult[] = [];
  let uploadStaging: StagingSweepResult = {
    listed: 0,
    deleted: 0,
    refused: null,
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
      privateBucketsRefused,
      imageBuckets,
      uploadStaging,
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
        privateBucketsRefused,
        imageBuckets,
        uploadStaging,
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
      privateBucketsRefused,
      imageBuckets,
      uploadStaging,
      errors,
      timestamp: new Date().toISOString(),
    };
  }

  try {
    // Every bucket is planned before any deletes, so a failed read deletes nothing.
    const sweeps = [
      await planBucket(
        supabase,
        "documents",
        documentsBucketPaths,
        releasedDocumentPaths,
      ),
      await planBucket(
        supabase,
        "support-attachments",
        supportAttachmentPaths,
        releasedSupportPaths,
      ),
      await planBucket(
        supabase,
        BLOG_SUBMISSIONS_BUCKET,
        blogSubmissionPaths,
        async (unnamed) => new Set(await erasedPersonDocuments(unnamed)),
      ),
    ];
    orphanedFilesFound = sweeps.reduce((n, sweep) => n + sweep.found, 0);

    console.log(
      `\n🗑️ Deleting orphaned files older than ${ORPHAN_GRACE_PERIOD_DAYS} days...`,
    );
    for (const sweep of sweeps) {
      if (sweep.refused) {
        privateBucketsRefused.push(`${sweep.bucket}: ${sweep.refused}`);
      }
      orphanedFilesDeleted += await deleteOrphanedFiles(
        supabase,
        sweep.bucket,
        sweep.paths,
        errors,
      );
    }
    if (privateBucketsRefused.length > 0) {
      errors.push(...privateBucketsRefused);
      reportSentryMessage(
        "Document storage orphan sweep refused a private bucket",
        {
          subsystem: "storage",
          op: "reconcile-document-storage.private",
          level: "warning",
          fingerprint: ["reconcile-document-storage", "private-buckets"],
          extra: { refused: privateBucketsRefused },
        },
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
    privateBucketsRefused,
    imageBuckets,
    uploadStaging,
    errors,
    timestamp: new Date().toISOString(),
  };
}
