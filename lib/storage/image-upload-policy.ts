/**
 * The closed table of public image upload targets: bucket, size cap and types
 * per target, the request bodies both image routes parse, and the refusal
 * vocabulary the uploaders show. Client-safe.
 */

import * as z from "zod";

import { BUCKET_POLICIES, IMAGE_TYPES } from "./bucket-policies";

const MB = 1024 * 1024;

export const PLAN_IMAGE_TYPES = [
  "webinar-plans",
  "class-plans",
  "consultation-plans",
  "subscription-plans",
  "digital-products",
] as const;
export type PlanImageType = (typeof PLAN_IMAGE_TYPES)[number];

/** The `plan-images` folder that holds one plan's or product's covers; erasure lists it by the id. */
export function coverFolder(planType: PlanImageType, planId: string): string {
  return `${planType}/${planId}`;
}

export type ImageBucket =
  "profile-images" | "plan-images" | "organization-images" | "profile-media";

export interface ImageTargetPolicy {
  bucket: ImageBucket;
  maxBytes: number;
  mimeTypes: readonly string[];
}

export const IMAGE_TARGET_POLICY = {
  AVATAR: {
    bucket: "profile-images",
    maxBytes: BUCKET_POLICIES["profile-images"].fileSizeLimit,
    mimeTypes: BUCKET_POLICIES["profile-images"].allowedMimeTypes,
  },
  DISPLAY_IMAGE: {
    bucket: "profile-images",
    maxBytes: BUCKET_POLICIES["profile-images"].fileSizeLimit,
    mimeTypes: BUCKET_POLICIES["profile-images"].allowedMimeTypes,
  },
  // The bucket also holds intro videos; a cover takes images only, up to 5 MB.
  CONSULTANT_COVER: {
    bucket: "profile-media",
    maxBytes: 5 * MB,
    mimeTypes: IMAGE_TYPES,
  },
  PLAN_COVER: {
    bucket: "plan-images",
    maxBytes: BUCKET_POLICIES["plan-images"].fileSizeLimit,
    mimeTypes: BUCKET_POLICIES["plan-images"].allowedMimeTypes,
  },
  // A logo is capped below its bucket's limit; the commit enforces it.
  ORG_LOGO: {
    bucket: "organization-images",
    maxBytes: 2 * MB,
    mimeTypes: BUCKET_POLICIES["organization-images"].allowedMimeTypes,
  },
  ORG_BANNER: {
    bucket: "organization-images",
    maxBytes: BUCKET_POLICIES["organization-images"].fileSizeLimit,
    mimeTypes: BUCKET_POLICIES["organization-images"].allowedMimeTypes,
  },
} as const satisfies Record<string, ImageTargetPolicy>;

export type ImageUploadTarget = keyof typeof IMAGE_TARGET_POLICY;

/** The image buckets the upload targets write, each listed once. */
export const IMAGE_BUCKETS: readonly ImageBucket[] = [
  ...new Set(Object.values(IMAGE_TARGET_POLICY).map((p) => p.bucket)),
];

const id = z.string().trim().min(1).max(64);

function targetUnion<T extends z.ZodRawShape>(extra: T) {
  return z.discriminatedUnion("target", [
    z.object({ target: z.literal("AVATAR"), ...extra }),
    z.object({ target: z.literal("DISPLAY_IMAGE"), ...extra }),
    z.object({
      target: z.literal("CONSULTANT_COVER"),
      expertProfileId: id,
      ...extra,
    }),
    z.object({
      target: z.literal("PLAN_COVER"),
      planType: z.enum(PLAN_IMAGE_TYPES),
      planId: id,
      ...extra,
    }),
    z.object({ target: z.literal("ORG_LOGO"), orgId: id, ...extra }),
    z.object({ target: z.literal("ORG_BANNER"), orgId: id, ...extra }),
  ]);
}

export const ImageUploadUrlRequestSchema = targetUnion({
  mimeType: z.string().trim().min(1).max(120),
  sizeBytes: z.number().int().positive(),
});

export const ImageCommitRequestSchema = targetUnion({
  path: z.string().trim().min(1).max(512),
});

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown
  ? Omit<T, K>
  : never;

/** Which image a caller names; the server derives every storage path from it. */
export type ImageSubject = DistributiveOmit<
  z.infer<typeof ImageCommitRequestSchema>,
  "path"
>;

export const ImageUploadUrlResponseSchema = z.object({
  path: z.string().min(1),
  signedUrl: z.string().url(),
  token: z.string().min(1),
  mimeType: z.string().min(1),
});

export const ImageCommitResponseSchema = z.object({ url: z.string().url() });

export const ImageUploadErrorCode = z.enum([
  "UNAUTHORIZED",
  "FORBIDDEN",
  "INVALID_INPUT",
  "IMAGE_TYPE_UNSUPPORTED",
  "IMAGE_TOO_LARGE",
  "IMAGE_CONTENT_MISMATCH",
  "IMAGE_NOT_UPLOADED",
  "IMAGE_PATH_INVALID",
  "IMAGE_ALREADY_COMMITTED",
  "IMAGE_CHANGED",
  "STORAGE_UNAVAILABLE",
  "SERVER_ERROR",
]);
export type ImageUploadErrorCode = z.infer<typeof ImageUploadErrorCode>;

export const IMAGE_UPLOAD_ERROR_STATUS: Record<ImageUploadErrorCode, number> = {
  UNAUTHORIZED: 401,
  FORBIDDEN: 403,
  INVALID_INPUT: 400,
  IMAGE_TYPE_UNSUPPORTED: 415,
  IMAGE_TOO_LARGE: 413,
  IMAGE_CONTENT_MISMATCH: 415,
  IMAGE_NOT_UPLOADED: 404,
  IMAGE_PATH_INVALID: 400,
  IMAGE_ALREADY_COMMITTED: 409,
  IMAGE_CHANGED: 409,
  STORAGE_UNAVAILABLE: 503,
  SERVER_ERROR: 500,
};

/** The sentence an uploader shows for a refusal; the size cap is named when the target is known. */
export function imageUploadErrorMessage(
  code: ImageUploadErrorCode,
  target?: ImageUploadTarget,
): string {
  switch (code) {
    case "UNAUTHORIZED":
      return "Sign in again to change this image.";
    case "FORBIDDEN":
      return "You don't have permission to change this image.";
    case "INVALID_INPUT":
      return "That request wasn't valid. Reload the page and try again.";
    case "IMAGE_TYPE_UNSUPPORTED":
      return "Upload a JPEG, PNG or WebP image.";
    case "IMAGE_TOO_LARGE":
      return target
        ? `The image is larger than ${Math.round(IMAGE_TARGET_POLICY[target].maxBytes / MB)} MB.`
        : "The image is too large.";
    case "IMAGE_CONTENT_MISMATCH":
      return "The file isn't a real JPEG, PNG or WebP image, though its name or type says it is.";
    case "IMAGE_NOT_UPLOADED":
      return "The upload didn't reach storage. Try again.";
    case "IMAGE_PATH_INVALID":
      return "That upload doesn't belong to this image. Try again.";
    case "IMAGE_ALREADY_COMMITTED":
      return "This image is already saved.";
    case "IMAGE_CHANGED":
      return "The image was changed somewhere else at the same time. Reload to see it.";
    case "STORAGE_UNAVAILABLE":
      return "Image storage is unavailable. Try again in a minute.";
    case "SERVER_ERROR":
      return "Something went wrong saving the image. Try again.";
  }
}

/** `image/jpg` is a browser alias for `image/jpeg`. */
export function normalizeImageMime(mimeType: string): string {
  return mimeType === "image/jpg" ? "image/jpeg" : mimeType;
}

/** The refusal a file would get before any request is made; null when it may be uploaded. */
export function checkImageFile(
  target: ImageUploadTarget,
  file: { type: string; size: number },
): ImageUploadErrorCode | null {
  const policy: ImageTargetPolicy = IMAGE_TARGET_POLICY[target];
  if (!policy.mimeTypes.includes(file.type)) return "IMAGE_TYPE_UNSUPPORTED";
  if (file.size > policy.maxBytes) return "IMAGE_TOO_LARGE";
  if (file.size <= 0) return "INVALID_INPUT";
  return null;
}

/** The `accept` attribute for a target's file picker. */
export function imageAcceptAttr(target: ImageUploadTarget): string {
  return IMAGE_TARGET_POLICY[target].mimeTypes.join(",");
}
