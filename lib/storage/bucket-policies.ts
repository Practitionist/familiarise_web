/**
 * One explicit policy per storage bucket the app provisions. A bucket without
 * an entry is refused, never created with a fallback, because the old default
 * created any unlisted bucket public and exposed every object it held.
 *
 * Documents use the session-document allowlist, so a bucket and the route that
 * writes to it can never disagree about what is allowed.
 */

import {
  BLOG_FILE_MAX_BYTES,
  BLOG_FILE_MIME_TYPES,
} from "@/lib/blog-submissions/contract";
import {
  ALLOWED_FILE_MIME_TYPES,
  MAX_FILE_BYTES,
} from "@/lib/documents/file-policy";
import {
  INTRO_VIDEO_CONTENT_TYPE,
  INTRO_VIDEO_MAX_BYTES,
} from "@/lib/profiles/intro-video-contract";
import {
  SUPPORT_ATTACHMENT_MAX_BYTES,
  SUPPORT_ATTACHMENT_MIME_TYPES,
} from "@/lib/support/attachment-policy";

const MB = 1024 * 1024;
export const IMAGE_TYPES = [
  "image/jpeg",
  "image/jpg",
  "image/png",
  "image/webp",
] as const;

export interface BucketPolicy {
  public: boolean;
  fileSizeLimit: number;
  allowedMimeTypes?: readonly string[];
}

export const BUCKET_POLICIES = {
  documents: {
    public: false,
    fileSizeLimit: MAX_FILE_BYTES,
    allowedMimeTypes: [...ALLOWED_FILE_MIME_TYPES],
  },
  "plan-images": {
    public: true,
    fileSizeLimit: 5 * MB,
    allowedMimeTypes: [...IMAGE_TYPES],
  },
  "profile-images": {
    public: true,
    fileSizeLimit: 2 * MB,
    allowedMimeTypes: [...IMAGE_TYPES],
  },
  "organization-images": {
    public: true,
    fileSizeLimit: 5 * MB,
    // No SVG: an SVG can carry script, and nothing here can sanitise one.
    allowedMimeTypes: [...IMAGE_TYPES],
  },
  // Expert cover images and intro videos; both sit on cached public pages.
  "profile-media": {
    public: true,
    fileSizeLimit: 50 * MB,
    allowedMimeTypes: ["video/mp4", ...IMAGE_TYPES],
  },
  "support-attachments": {
    public: false,
    fileSizeLimit: SUPPORT_ATTACHMENT_MAX_BYTES,
    allowedMimeTypes: [...SUPPORT_ATTACHMENT_MIME_TYPES],
  },
  // Articles experts submit for the blog, with their images; the commit sets each kind's own limits.
  "blog-submissions": {
    public: false,
    fileSizeLimit: Math.max(...Object.values(BLOG_FILE_MAX_BYTES)),
    allowedMimeTypes: [...BLOG_FILE_MIME_TYPES],
  },
  // Organisation data export bundles hold personal data; the download route signs each read.
  "org-exports": {
    public: false,
    fileSizeLimit: 50 * MB,
    allowedMimeTypes: ["application/json"],
  },
  // Every unchecked upload waits here: the largest staged target's cap and the union of their types.
  // Each target's own cap and types are enforced at its grant and its commit.
  "upload-staging": {
    public: false,
    fileSizeLimit: Math.max(MAX_FILE_BYTES, 5 * MB, INTRO_VIDEO_MAX_BYTES),
    allowedMimeTypes: [
      ...new Set([
        ...ALLOWED_FILE_MIME_TYPES,
        ...IMAGE_TYPES,
        INTRO_VIDEO_CONTENT_TYPE,
        ...BLOG_FILE_MIME_TYPES,
      ]),
    ],
  },
} as const satisfies Record<string, BucketPolicy>;

/** The private bucket every browser upload lands in until its commit checks the bytes. */
export const UPLOAD_STAGING_BUCKET =
  "upload-staging" satisfies keyof typeof BUCKET_POLICIES;

export const DATA_EXPORT_BUCKET =
  "org-exports" satisfies keyof typeof BUCKET_POLICIES;

export const BLOG_SUBMISSIONS_BUCKET =
  "blog-submissions" satisfies keyof typeof BUCKET_POLICIES;

/** The policy for a listed bucket, with caller limits merged over it; visibility is never overridable. */
export function bucketPolicyFor(
  bucketName: string,
  override?: Omit<Partial<BucketPolicy>, "public">,
): BucketPolicy | null {
  const base = (BUCKET_POLICIES as Record<string, BucketPolicy | undefined>)[
    bucketName
  ];
  // A bucket with no entry is not provisioned, even when the caller supplies
  // options: adding the bucket to the registry is the review gate.
  if (!base) return null;
  return {
    public: base.public,
    fileSizeLimit: override?.fileSizeLimit ?? base.fileSizeLimit,
    allowedMimeTypes: override?.allowedMimeTypes ?? base.allowedMimeTypes,
  };
}
