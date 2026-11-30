import "server-only";

import { readStoredObjectHead } from "@/lib/documents/storage-verify";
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
 * object. A commit that has checked the staged bytes copies them to a key
 * minted at commit time, `<folder>/<uuid>.<commitUuid>.<ext>`, which only that
 * commit knows until its row or column names it.
 */

const UUID = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";

/** The staged copy of a destination object: `<bucket>/<path>` in the staging bucket. */
export function stagingKey(bucket: string, path: string): string {
  return `${bucket}/${path}`;
}

/** A single-use signed upload URL for the staged copy of `bucket/path`; null when storage is unavailable. */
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

/** A signed link that reads the staged object by range for `seconds`; null when storage is unavailable. */
export async function signStagedRead(
  bucket: string,
  path: string,
  seconds: number,
): Promise<string | null> {
  if (!supabaseAdmin) return null;
  const { data, error } = await supabaseAdmin.storage
    .from(UPLOAD_STAGING_BUCKET)
    .createSignedUrl(stagingKey(bucket, path), seconds);
  return error || !data?.signedUrl ? null : data.signedUrl;
}

/** The staged object's size and first 4 KiB, read by range. */
export function readStagedObject(bucket: string, path: string) {
  return readStoredObjectHead(UPLOAD_STAGING_BUCKET, stagingKey(bucket, path));
}

/** True only for a grant key `<folder>/<uuid>.<ext>`; a published key is never a commit path. */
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
 * old single-uuid layout) and every key published from it.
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

/** `<folder>/<grantUuid>.<commitUuid>.<ext>`: a key minted per commit, never reused. */
function publishedKeyFor(path: string): string {
  const dot = path.lastIndexOf(".");
  return `${path.slice(0, dot)}.${globalThis.crypto.randomUUID()}${path.slice(dot)}`;
}

/**
 * Copies a checked staged object to a fresh key in `bucket` and returns that
 * key. Any copy error, a taken key included, is null and keeps the staged object.
 */
export async function publishStaged(
  bucket: string,
  path: string,
  op: string,
): Promise<string | null> {
  if (!supabaseAdmin) return null;
  const key = publishedKeyFor(path);
  const { error } = await supabaseAdmin.storage
    .from(UPLOAD_STAGING_BUCKET)
    .copy(stagingKey(bucket, path), key, { destinationBucket: bucket });
  if (!error) return key;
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

/** Deletes a published copy no row references; one left behind is the bucket's orphan sweep's. */
export async function discardPublished(
  bucket: string,
  key: string,
): Promise<void> {
  await deleteAsset(bucket, key).catch(() => false);
}
