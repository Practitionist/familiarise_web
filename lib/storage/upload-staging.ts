import "server-only";

import {
  readStoredObjectHead,
  verifyDirectUploadedObject,
} from "@/lib/documents/storage-verify";
import { reportSentryError } from "@/lib/observability/report";
import {
  deleteAsset,
  ensureBucketExists,
  supabaseAdmin,
} from "@/lib/supabase-storage-core";
import { UPLOAD_STAGING_BUCKET } from "./bucket-policies";

/**
 * Every browser upload lands in the private staging bucket under its grant
 * key `<folder>/<uuid>.<ext>`; nothing in the database references a staged
 * object. A commit copies the staged object to a private claim, checks the
 * claim's bytes and copies the claim to a key minted at commit time,
 * `<folder>/<uuid>.<commitUuid>.<ext>`, which only that commit knows until its
 * row or column names it.
 */

const UUID = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";

/** The staged copy of a destination object: `<bucket>/<path>` in the staging bucket. */
function stagingKey(bucket: string, path: string): string {
  return `${bucket}/${path}`;
}

/**
 * The staging-bucket folder holding every staged object and claim under `bucket/folder`, for a
 * purge to list. Every staged key ends in a name with a dot, so a folder whose last name has one is refused.
 */
export function stagedFolder(bucket: string, folder: string): string {
  const name = folder.slice(folder.lastIndexOf("/") + 1);
  if (name === "" || name.includes(".")) {
    throw new RangeError("A staged folder never names a staged object");
  }
  return stagingKey(bucket, folder);
}

/** A signed upload URL for the staged copy of `bucket/path`; it cannot replace an existing object. Null when storage is unavailable. */
export async function signStagedUpload(
  bucket: string,
  path: string,
  op: string,
): Promise<{ signedUrl: string; token: string } | null> {
  if (
    !supabaseAdmin ||
    !(await ensureBucketExists(UPLOAD_STAGING_BUCKET)) ||
    !(await ensureBucketExists(bucket))
  ) {
    return null;
  }
  const { data, error } = await supabaseAdmin.storage
    .from(UPLOAD_STAGING_BUCKET)
    .createSignedUploadUrl(stagingKey(bucket, path), { upsert: false });
  if (error || !data?.signedUrl) {
    reportSentryError(error ?? new Error("No signed upload URL"), {
      subsystem: "storage",
      op,
    });
    return null;
  }
  return { signedUrl: data.signedUrl, token: data.token };
}

/** True only for a grant key `<folder>/<uuid>.<ext>`; a published key or a claim is never a commit path. */
export function isGrantKey(folder: string, path: string): boolean {
  if (!path.startsWith(`${folder}/`)) return false;
  return new RegExp(`^${UUID}\\.[a-z0-9]+$`).test(
    path.slice(folder.length + 1),
  );
}

/** The grant uuid a key starts with, in its grant or its published shape; null otherwise. */
function grantIdOf(path: string): string | null {
  const name = path.slice(path.lastIndexOf("/") + 1);
  return new RegExp(`^(${UUID})\\.`).exec(name)?.[1] ?? null;
}

/**
 * The prefix every key of this grant starts with: the grant key itself (the
 * old single-uuid layout), its claims and every key published from it.
 */
export function grantKeyPrefix(grantPath: string): string {
  return `${grantPath.slice(0, grantPath.lastIndexOf("."))}.`;
}

/** The grant-stem test: `stored` is the grant key or a key published from it, in the same folder. */
export function isKeyOfGrant(
  stored: string | null,
  grantPath: string,
): boolean {
  const grantId = grantIdOf(grantPath);
  return (
    grantId !== null &&
    stored !== null &&
    stored.startsWith(grantKeyPrefix(grantPath)) &&
    grantIdOf(stored) === grantId
  );
}

/** `<folder>/<grantUuid>.<infix><uuid>.<ext>`: a key minted per attempt, never reused. */
function mintedKeyFor(path: string, infix: string): string {
  const dot = path.lastIndexOf(".");
  // Random v4, not newId(): an object name must be unguessable.
  return `${path.slice(0, dot)}.${infix}${globalThis.crypto.randomUUID()}${path.slice(dot)}`;
}

type ObjectProblem = "STORAGE_MISSING" | "STORAGE_UNAVAILABLE";

/** A storage copy's error: 404-class means the source is gone, anything else is transient. */
function copyProblem(error: {
  status?: number;
  statusCode?: string;
}): ObjectProblem {
  return error.status === 404 ||
    error.statusCode === "404" ||
    error.statusCode === "NoSuchKey"
    ? "STORAGE_MISSING"
    : "STORAGE_UNAVAILABLE";
}

/**
 * A commit attempt's private copy of its staged object. Every check reads the
 * claim and the publish copies it, so the published bytes are the checked
 * bytes. A claim whose copy failed answers as its staged object would.
 */
export interface StagedClaim {
  /** The claim's size and first 4 KiB, read by range. */
  readHead(): ReturnType<typeof readStoredObjectHead>;
  /** The size cap and magic-byte check; a violation deletes the staged object too. */
  verify(
    claimedMimeType: string,
  ): ReturnType<typeof verifyDirectUploadedObject>;
  /** A link that reads the claim by range for `seconds`; null when storage is unavailable. */
  signRead(seconds: number): Promise<string | null>;
  /** Copies the claim to a fresh key in the destination bucket; null on any copy error. */
  publish(): Promise<PublishedCopy | null>;
}

/** A commit's fresh copy of grant `path`, at `key` in `bucket`; only this commit knows it until a row names it. */
export interface PublishedCopy {
  readonly bucket: string;
  readonly path: string;
  readonly key: string;
}

/**
 * Claims the staged object of `bucket/path` at a key no upload link was ever
 * signed for, runs `run` against the claim, and deletes the claim when `run`
 * ends, whatever the outcome; one left by a crash is the staging sweep's.
 */
export async function withStagedClaim<T>(
  bucket: string,
  path: string,
  op: string,
  run: (claim: StagedClaim) => Promise<T>,
): Promise<T> {
  const claimKey = stagingKey(bucket, mintedKeyFor(path, "claim-"));
  const failure = await copyToClaim(stagingKey(bucket, path), claimKey, op);
  const folderPrefix = stagingKey(
    bucket,
    path.slice(0, path.lastIndexOf("/") + 1),
  );
  const claim: StagedClaim = {
    readHead: async () =>
      failure
        ? { ok: false, code: failure }
        : readStoredObjectHead(UPLOAD_STAGING_BUCKET, claimKey),
    verify: async (claimedMimeType) => {
      if (failure) return { ok: false, code: failure };
      const verified = await verifyDirectUploadedObject({
        bucket: UPLOAD_STAGING_BUCKET,
        storagePath: claimKey,
        requiredPrefix: folderPrefix,
        claimedMimeType,
      });
      if (
        !verified.ok &&
        (verified.code === "FILE_TOO_LARGE" ||
          verified.code === "UNSUPPORTED_FILE_TYPE")
      ) {
        await discardStaged(bucket, path);
      }
      return verified;
    },
    signRead: async (seconds) => {
      if (failure || !supabaseAdmin) return null;
      const { data, error } = await supabaseAdmin.storage
        .from(UPLOAD_STAGING_BUCKET)
        .createSignedUrl(claimKey, seconds);
      return error || !data?.signedUrl ? null : data.signedUrl;
    },
    publish: async () =>
      failure ? null : copyFromClaim(claimKey, bucket, path, op),
  };
  try {
    return await run(claim);
  } finally {
    if (!failure) {
      await deleteAsset(UPLOAD_STAGING_BUCKET, claimKey).catch(() => false);
    }
  }
}

async function copyToClaim(
  from: string,
  claimKey: string,
  op: string,
): Promise<ObjectProblem | null> {
  if (!supabaseAdmin) return "STORAGE_UNAVAILABLE";
  const { error } = await supabaseAdmin.storage
    .from(UPLOAD_STAGING_BUCKET)
    .copy(from, claimKey, { destinationBucket: UPLOAD_STAGING_BUCKET });
  if (!error) return null;
  const problem = copyProblem(error);
  if (problem === "STORAGE_UNAVAILABLE") {
    reportSentryError(error, { subsystem: "storage", op: `${op}.claim` });
  }
  return problem;
}

/** Any copy error, a taken key included, is null and keeps the staged object. */
async function copyFromClaim(
  claimKey: string,
  bucket: string,
  path: string,
  op: string,
): Promise<PublishedCopy | null> {
  if (!supabaseAdmin) return null;
  const key = mintedKeyFor(path, "");
  const { error } = await supabaseAdmin.storage
    .from(UPLOAD_STAGING_BUCKET)
    .copy(claimKey, key, { destinationBucket: bucket });
  if (!error) return { bucket, path, key };
  reportSentryError(error, { subsystem: "storage", op: `${op}.copy` });
  return null;
}

/** Deletes the staged copy; one left behind is removed by the 24 hour staging sweep. */
export async function discardStaged(
  bucket: string,
  path: string,
): Promise<void> {
  await deleteAsset(UPLOAD_STAGING_BUCKET, stagingKey(bucket, path)).catch(
    () => false,
  );
}

/** What a commit's write proved: its row holds the copy, another row holds the grant, the write declined the owner, or a compare-and-swap matched no row. */
export type PublishedWrite = "written" | "replayed" | "refused" | "lost";

type ErrorClass = abstract new (...args: never[]) => Error;

/**
 * Runs the write that records a published copy and settles the attempt's
 * objects by what is known. Written: the staged object goes.
 * Replayed or refused: the copy and the staged object go. Lost: the copy goes and the
 * staged object stays for a retry. A thrown `refusals` class was thrown by the
 * write's own code before it returned, so the write rolled back: the copy and
 * the staged object go. Any other error leaves the write's outcome unknown:
 * both stay, for a retry of the grant or the bucket's orphan sweep.
 */
export async function settlePublishedWrite<T>(
  published: PublishedCopy,
  refusals: readonly ErrorClass[],
  write: () => Promise<T>,
  outcomeOf: (result: T) => PublishedWrite,
): Promise<T> {
  const { bucket, path, key } = published;
  let result: T;
  try {
    result = await write();
  } catch (error) {
    if (refusals.some((refusal) => error instanceof refusal)) {
      await deleteAsset(bucket, key).catch(() => false);
      await discardStaged(bucket, path);
    }
    throw error;
  }
  const outcome = outcomeOf(result);
  if (outcome !== "written") await deleteAsset(bucket, key).catch(() => false);
  if (outcome !== "lost") await discardStaged(bucket, path);
  return result;
}
