import "server-only";
import * as Sentry from "@sentry/nextjs";

import { bucketPolicyFor } from "@/lib/storage/bucket-policies";

interface TransformOptions {
  width?: number;
  height?: number;
  resize?: "cover" | "contain" | "fill";
  quality?: number;
  // format is not a direct option here; Supabase handles it via accept headers or URL extension
}

// Clients and primitives live in the marker-free leaf module so cron processes can import them.
import {
  supabaseAdmin,
  adminStorage,
  ensureBucketExists,
  generateStorageFileName,
  deleteAsset,
  deleteAppointmentDocument,
} from "./supabase-storage-core";

// Public CDN URL for an object, optionally transformed.
const getPublicAssetUrl = (
  bucket: string,
  path: string,
  transform?: TransformOptions,
): string => {
  const { data } = adminStorage()
    .from(bucket)
    .getPublicUrl(path, transform ? { transform } : undefined);
  return data.publicUrl;
};

// Signed URL for a private object.
const getSignedAssetUrl = (bucket: string, path: string, ttl = 3600) =>
  adminStorage().from(bucket).createSignedUrl(path, ttl);

// Plan material storage folders are keyed by kind.
export type PlanType = "consultation" | "mentorship" | "webinar" | "class";

/**
 * Delete plan material from Supabase storage
 */
const deletePlanMaterial = (storagePath: string): Promise<boolean> =>
  deleteAsset("documents", storagePath);

/**
 * Get manual bucket creation instructions
 */
const getManualBucketInstructions = (bucketName: string): string => {
  return `
To manually create the '${bucketName}' bucket:

1. Go to your Supabase Dashboard: https://supabase.com/dashboard
2. Select your project
3. Navigate to Storage > Buckets
4. Click "Create Bucket"
5. Set bucket name: "${bucketName}"
6. Leave the "Public bucket" option off
7. Click "Create bucket"

OR

Add SUPABASE_SERVICE_ROLE_KEY environment variable for automatic bucket creation.
You can find this key in: Dashboard > Settings > API > service_role key
`.trim();
};

/**
 * Generic upload to Supabase storage (Buffer-based, explicit contentType).
 * Returns { url, error } - url is the signed (private) or public URL if successful.
 */
const uploadToSupabase = async (
  storagePath: string,
  buffer: Buffer,
  mimeType: string,
  bucketName: string = "documents",
): Promise<{ url: string | null; error: string | null }> => {
  try {
    // Ensure bucket exists — its policy (visibility, MIME, size) lives in
    // `lib/storage/bucket-policies.ts`, not at this call site.
    const isPrivateBucket = bucketPolicyFor(bucketName)?.public === false;
    const bucketReady = await ensureBucketExists(bucketName);
    if (!bucketReady) {
      return {
        url: null,
        error: `Bucket '${bucketName}' not found and could not be created`,
      };
    }

    // Upload file
    const { error: uploadError } = await adminStorage()
      .from(bucketName)
      .upload(storagePath, buffer, {
        contentType: mimeType,
        cacheControl: "3600",
        upsert: true,
      });

    if (uploadError) {
      console.error("Supabase upload error:", uploadError);
      Sentry.captureException(new Error(uploadError.message), {
        tags: { subsystem: "storage" },
      });
      return { url: null, error: uploadError.message };
    }

    // Private buckets: generate a signed URL via admin client
    // Public buckets: use getPublicUrl for permanent, CDN-friendly links
    if (isPrivateBucket) {
      const { data: signedUrlData, error: signedUrlError } =
        await getSignedAssetUrl(bucketName, storagePath);

      if (signedUrlError || !signedUrlData?.signedUrl) {
        console.error("Failed to create signed URL:", signedUrlError);
        // Upload succeeded but signing failed — best-effort remove the now-orphaned
        // object so a failed upload doesn't leave a dangling file. (#945 review)
        await deleteAsset(bucketName, storagePath);
        Sentry.captureException(
          signedUrlError instanceof Error
            ? signedUrlError
            : new Error("Failed to create signed URL"),
          { tags: { subsystem: "storage" } },
        );
        return { url: null, error: "Failed to generate document URL" };
      }

      return { url: signedUrlData.signedUrl, error: null };
    }

    return { url: getPublicAssetUrl(bucketName, storagePath), error: null };
  } catch (error) {
    console.error("Error in uploadToSupabase:", error);
    Sentry.captureException(
      error instanceof Error ? error : new Error(String(error)),
      { tags: { subsystem: "storage" } },
    );
    return {
      url: null,
      error: error instanceof Error ? error.message : "Upload failed",
    };
  }
};

/**
 * Generic delete from Supabase storage
 */
const deleteFromSupabase = (
  storagePath: string,
  bucketName: string = "documents",
): Promise<boolean> => deleteAsset(bucketName, storagePath);

export {
  generateStorageFileName,
  deleteAppointmentDocument,
  // Plan materials
  deletePlanMaterial,
  // Generic upload/delete
  uploadToSupabase,
  deleteFromSupabase,
  // Utility functions
  ensureBucketExists,
  getManualBucketInstructions,
  supabaseAdmin,
};
