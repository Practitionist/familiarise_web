/**
 * Supabase storage clients and the two primitives every upload path needs.
 *
 * Carries no `server-only` marker: `lib/supabase.ts` imports it, and it throws
 * outside Next's `react-server` condition, so bare-Node cron processes must
 * import storage from here. `lib/supabase.ts` re-exports every name unchanged.
 */
import { createClient, SupabaseClient } from "@supabase/supabase-js";
import * as z from "zod";

const missingObjectErrorSchema = z.object({ code: z.literal("NoSuchKey") });

import {
  bucketPolicyFor,
  type BucketPolicy,
} from "@/lib/storage/bucket-policies";

const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
const supabaseServiceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;

if (!supabaseUrl) {
  throw new Error(
    "NEXT_PUBLIC_SUPABASE_URL is not defined in environment variables.",
  );
}

// Every server-side storage call runs on the service-role client.
let supabaseAdminInstance: SupabaseClient | null = null;
if (supabaseServiceKey) {
  try {
    supabaseAdminInstance = createClient(supabaseUrl, supabaseServiceKey);
  } catch (error) {
    console.error("Error creating Supabase admin client:", error);
  }
} else {
  console.warn(
    "⚠️  SUPABASE_SERVICE_ROLE_KEY not found in environment variables — storage uploads, signed URLs and deletes will fail.",
  );
  console.warn(
    "   Get it from: Supabase Dashboard → Settings → API → service_role key (⚠️  Keep this secret!)",
  );
}

export const supabaseAdmin: SupabaseClient | null = supabaseAdminInstance;

/** The service-role storage API; throws when the key is not configured. */
export function adminStorage(): SupabaseClient["storage"] {
  if (!supabaseAdmin) {
    throw new Error(
      "SUPABASE_SERVICE_ROLE_KEY is required for storage operations.",
    );
  }
  return supabaseAdmin.storage;
}

/**
 * Centralized MIME type to file extension map.
 * Used by generateStorageFileName() to derive extensions from MIME types
 * instead of user-controlled file.name values.
 */
const MIME_TO_EXT: Record<string, string> = {
  // Images
  "image/jpeg": "jpg",
  "image/jpg": "jpg",
  "image/png": "png",
  "image/gif": "gif",
  "image/webp": "webp",
  // Documents
  "application/pdf": "pdf",
  "application/msword": "doc",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document":
    "docx",
  "application/vnd.ms-excel": "xls",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": "xlsx",
  "application/vnd.ms-powerpoint": "ppt",
  "application/vnd.openxmlformats-officedocument.presentationml.presentation":
    "pptx",
  "text/plain": "txt",
  "text/csv": "csv",
  "text/markdown": "md",
  "application/zip": "zip",
  "application/x-rar-compressed": "rar",
  // Video
  "video/mp4": "mp4",
  "video/webm": "webm",
  "video/quicktime": "mov",
  "video/x-msvideo": "avi",
  // Fallback
  "application/octet-stream": "bin",
};

/**
 * Generate a UUID-based storage filename with MIME-derived extension.
 * Guarantees uniqueness (UUID v4) and security (extension from MIME, not user input).
 */
export function generateStorageFileName(mimeType: string): string {
  const ext = MIME_TO_EXT[mimeType];
  if (!ext) throw new Error(`Unsupported MIME type: ${mimeType}`);
  // Random v4, not newId(): a public object name must be unguessable.
  return `${globalThis.crypto.randomUUID()}.${ext}`;
}

/** Caller limits; visibility comes only from the bucket registry. */
export interface BucketOptions {
  allowedMimeTypes?: readonly string[];
  fileSizeLimit?: number;
}

// Buckets proven to exist this process — skip the existence round-trip once seen.
const knownBuckets = new Set<string>();

/** Set equality for a small allow-list, without sorting. */
function sameMembers(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  const seen = new Set(b);
  return a.every((item) => seen.has(item));
}

/**
 * Bring an EXISTING bucket's settings up to the ones the caller asked for.
 *
 * `createBucket` only runs the first time, so before this the options argument
 * was silently ignored for every bucket that already existed — a bucket kept
 * whatever limits it was born with, and raising a caller's `fileSizeLimit` did
 * nothing at all. The recordings bucket sat at 500MB that way while the code
 * around it was changed to expect more (#1314).
 *
 * A visibility mismatch is security-relevant: if the bucket cannot be read or
 * its visibility cannot be changed, provisioning fails rather than letting a
 * private bucket stay public. Size and MIME limits remain best-effort: the
 * Supabase FREE plan clamps every object to 50MB whatever the bucket says, so a
 * bucket that cannot be widened is still usable.
 */
async function reconcileBucketOptions(
  bucketName: string,
  options?: BucketPolicy,
): Promise<boolean> {
  if (!options || !supabaseAdmin) return true;

  const { data: bucket, error: readError } =
    await supabaseAdmin.storage.getBucket(bucketName);
  if (readError || !bucket) {
    console.error(
      `Could not read bucket ${bucketName} settings: ${readError?.message ?? "bucket missing"}`,
    );
    return false;
  }

  const wantsSize =
    options.fileSizeLimit !== undefined &&
    Number(bucket.file_size_limit ?? 0) !== options.fileSizeLimit;
  const wantsPublic = bucket.public !== options.public;
  // A MIME-only drift is the one that actually bites: Stream's storage probe
  // uploads `text/plain`, and a bucket still carrying a video-only allow-list
  // rejects it with a 415 that reads like a credentials failure.
  //
  // Compared as sets rather than sorted lists. Order carries no meaning in an
  // allow-list, and sorting would invite Sonar's S2871 fix of `localeCompare` —
  // ICU collation is locale-dependent, so that can answer differently on CI
  // than on a laptop, which is exactly the bug class this repo bans it for.
  const wantsMime =
    options.allowedMimeTypes !== undefined &&
    !sameMembers(options.allowedMimeTypes, bucket.allowed_mime_types ?? []);
  if (!wantsSize && !wantsPublic && !wantsMime) return true;

  // Visibility always comes from the registry policy, never from a caller.
  const { error } = await supabaseAdmin.storage.updateBucket(bucketName, {
    public: options.public,
    ...(options.fileSizeLimit !== undefined
      ? { fileSizeLimit: options.fileSizeLimit }
      : {}),
    ...(options.allowedMimeTypes
      ? { allowedMimeTypes: [...options.allowedMimeTypes] }
      : {}),
  });

  if (error) {
    if (wantsPublic) {
      console.error(
        `Could not change bucket ${bucketName} visibility: ${error.message}`,
      );
      return false;
    }
    console.warn(
      `Could not update bucket ${bucketName} settings: ${error.message}`,
    );
    return true;
  }
  console.log(`Updated bucket ${bucketName} settings to match caller options`);
  return true;
}

/** Creates a bucket from its policy; a concurrent first create that won is adopted. */
async function createBucketFromPolicy(
  storage: ReturnType<typeof adminStorage>,
  bucketName: string,
  policy: BucketPolicy,
): Promise<boolean> {
  console.log(`Creating bucket: ${bucketName}`);
  const { error: createError } = await storage.createBucket(bucketName, {
    public: policy.public,
    fileSizeLimit: policy.fileSizeLimit,
    ...(policy.allowedMimeTypes
      ? { allowedMimeTypes: [...policy.allowedMimeTypes] }
      : {}),
  });
  if (createError) {
    const { data: raced } = await storage.getBucket(bucketName);
    if (!raced) {
      console.error(`Failed to create bucket ${bucketName}:`, createError);
      return false;
    }
    // The winner may have created it from another caller's options.
    if (!(await reconcileBucketOptions(bucketName, policy))) return false;
  } else {
    console.log(`Successfully created bucket: ${bucketName}`);
  }
  knownBuckets.add(bucketName);
  return true;
}

/**
 * Ensure a storage bucket exists, create it if it doesn't.
 * Existence is memoized per process; a later call that passes options
 * reconciles the settings of a bucket already confirmed.
 */
export const ensureBucketExists = async (
  bucketName: string,
  options?: BucketOptions,
): Promise<boolean> => {
  // A bucket with no policy is not provisioned: the old fallback created it
  // public with a document allowlist that no caller had chosen.
  const policy = bucketPolicyFor(bucketName, options);
  if (!policy) {
    console.error(
      `No storage policy for bucket "${bucketName}" — refusing to provision it.`,
    );
    return false;
  }
  // Memoization skips the existence probe, not the settings. A later caller
  // passing options to a bucket already seen without them would otherwise be
  // silently ignored for the rest of the process.
  if (knownBuckets.has(bucketName)) {
    if (options && !(await reconcileBucketOptions(bucketName, policy))) {
      return false;
    }
    return true;
  }
  try {
    const storage = adminStorage();
    // First check if bucket exists by trying to list files
    const { data: _files, error: listError } = await storage
      .from(bucketName)
      .list("", { limit: 1 });

    // If no error, bucket exists
    if (!listError) {
      if (!(await reconcileBucketOptions(bucketName, policy))) return false;
      knownBuckets.add(bucketName);
      return true;
    }

    // If error is "Bucket not found", create the bucket
    if (
      listError.message.includes("Bucket not found") ||
      listError.message.includes("not found")
    ) {
      return await createBucketFromPolicy(storage, bucketName, policy);
    }

    // Other errors
    console.error(`Error checking bucket ${bucketName}:`, listError);
    return false;
  } catch (error) {
    console.error(`Unexpected error ensuring bucket ${bucketName}:`, error);
    return false;
  }
};

/** Confirms every key via a deletion receipt or explicit missing-key metadata. */
export const removeObjects = async (
  bucket: string,
  paths: string[],
): Promise<boolean> => {
  if (paths.length === 0) return true;
  try {
    const api = adminStorage().from(bucket);
    const { data, error } = await api.remove(paths);
    if (error) {
      console.error(`Storage remove failed in ${bucket}:`, error.message);
      return false;
    }
    const removed = new Set((data ?? []).map((object) => object.name));
    for (const path of paths) {
      if (removed.has(path)) continue;
      // HEAD can hide the error code; metadata must identify a missing key explicitly.
      const { data: metadata, error: metadataError } = await api.info(path);
      if (
        metadata !== null ||
        !missingObjectErrorSchema.safeParse(metadataError).success
      ) {
        console.error(
          `Storage remove could not confirm absence of ${bucket}/${path}`,
          metadataError?.message ??
            "Object is present or absence is unconfirmed",
        );
        return false;
      }
    }
    return true;
  } catch (error) {
    console.error(`Storage remove failed in ${bucket}:`, error);
    return false;
  }
};

/** Remove a single object. Never throws; false means the object may survive. */
export const deleteAsset = (
  bucket: string,
  storagePath: string,
): Promise<boolean> => removeObjects(bucket, [storagePath]);

/** Delete an appointment document; lives here so bare-Node cron processes can import it. */
export const deleteAppointmentDocument = (
  storagePath: string,
): Promise<boolean> => deleteAsset("documents", storagePath);
