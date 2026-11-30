import "server-only";

import { z } from "zod";

import { reportSentryError } from "@/lib/observability/report";
import {
  deleteAsset,
  ensureBucketExists,
  supabaseAdmin,
} from "@/lib/supabase-storage-core";
import { UPLOAD_STAGING_BUCKET } from "./bucket-policies";

/**
 * Uploads to a public bucket land in the private staging bucket first; only a
 * commit that has checked the staged bytes copies them to the public key.
 */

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

// Storage answers 409 ResourceAlreadyExists when a copy's destination key is taken.
const destinationExistsSchema = z.union([
  z.object({ status: z.literal(409) }),
  z.object({ statusCode: z.literal("409") }),
  z.object({ code: z.literal("ResourceAlreadyExists") }),
]);

/** Copies a checked staged object to its public key; a key an earlier attempt already copied counts. */
export async function publishStaged(
  bucket: string,
  path: string,
  op: string,
): Promise<boolean> {
  if (!supabaseAdmin) return false;
  const { error } = await supabaseAdmin.storage
    .from(UPLOAD_STAGING_BUCKET)
    .copy(stagingKey(bucket, path), path, { destinationBucket: bucket });
  if (!error || destinationExistsSchema.safeParse(error).success) return true;
  reportSentryError(error, { subsystem: "storage", op: `${op}.copy` });
  return false;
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
