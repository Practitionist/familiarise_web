import { z } from "zod";
import type {
  BlogSubmissionFileKind,
  BlogSubmissionStatus,
} from "@prisma/client";

import { CATEGORY_IDS, isSubcategoryOf } from "@/lib/blog/categories";
import { MAX_FILE_BYTES } from "@/lib/documents/file-policy";
import { idSchema } from "@/schemas/common/id";

/**
 * The wire contract of the blog submission routes, shared by the routes, the
 * expert form and the staff queue. Client-safe.
 */

/** Submissions one expert may have waiting for a decision or a new version. */
export const MAX_OPEN_SUBMISSIONS = 3;
export const MAX_IMAGES = 5;
/** After this many answered change requests the next decision must be final. */
export const MAX_CHANGE_ROUNDS = 3;
/** Files uploaded and not yet submitted that one expert may hold: two full sets. */
export const MAX_PENDING_FILES = 2 * (1 + MAX_IMAGES);

/** `mimeType` is what the browser must PUT; the extension decides it, and the commit checks the bytes. */
const FILE_TYPES = {
  ARTICLE: {
    maxBytes: MAX_FILE_BYTES,
    mimeByExtension: {
      ".docx":
        "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
      ".md": "text/markdown",
    },
  },
  IMAGE: {
    maxBytes: 5 * 1024 * 1024,
    mimeByExtension: {
      ".jpg": "image/jpeg",
      ".jpeg": "image/jpeg",
      ".png": "image/png",
      ".webp": "image/webp",
    },
  },
} as const satisfies Record<
  BlogSubmissionFileKind,
  { maxBytes: number; mimeByExtension: Record<string, string> }
>;

export const BLOG_FILE_MAX_BYTES = {
  ARTICLE: FILE_TYPES.ARTICLE.maxBytes,
  IMAGE: FILE_TYPES.IMAGE.maxBytes,
};

/** The `accept` attribute of each file picker. */
export const BLOG_FILE_ACCEPT = {
  ARTICLE: Object.keys(FILE_TYPES.ARTICLE.mimeByExtension).join(","),
  IMAGE: Object.keys(FILE_TYPES.IMAGE.mimeByExtension).join(","),
};

/** Every type the submissions bucket holds. */
export const BLOG_FILE_MIME_TYPES: readonly string[] = [
  ...new Set(
    Object.values(FILE_TYPES).flatMap((type) =>
      Object.values(type.mimeByExtension),
    ),
  ),
];

/** The type a file is stored as, read off its extension; null when the kind does not take it. */
export function blogFileMimeType(
  kind: BlogSubmissionFileKind,
  originalName: string,
): string | null {
  const extension = /\.[a-z0-9]+$/i.exec(originalName)?.[0].toLowerCase();
  const types: Record<string, string> = FILE_TYPES[kind].mimeByExtension;
  return extension && Object.hasOwn(types, extension) ? types[extension] : null;
}

const fileFields = {
  kind: z.enum(["ARTICLE", "IMAGE"]),
  originalName: z.string().trim().min(1).max(255),
};

export const BlogFileUploadUrlRequestSchema = z.object({
  ...fileFields,
  fileSize: z.number().int().positive(),
});
export type BlogFileUploadUrlRequest = z.infer<
  typeof BlogFileUploadUrlRequestSchema
>;

export const BlogFileUploadUrlResponseSchema = z.object({
  uploadUrl: z.string().url(),
  storagePath: z.string().min(1),
  /** The Content-Type the PUT must send. */
  mimeType: z.string().min(1),
});
export type BlogFileUploadUrlResponse = z.infer<
  typeof BlogFileUploadUrlResponseSchema
>;

export const BlogFileCommitRequestSchema = z.object({
  ...fileFields,
  storagePath: z.string().trim().min(1).max(512),
});
export type BlogFileCommitRequest = z.infer<typeof BlogFileCommitRequestSchema>;

/** The two confirmations, shown word for word; new wording needs a new version. */
export const BLOG_CONFIRMATIONS = {
  version: "2026-12-23",
  ownWork: "I wrote this and may publish it",
  mayPublish: "Familiarise may edit and publish it",
} as const;

/** What the expert sends to create a submission, and again with each new version. */
export const BlogSubmissionInputSchema = z
  .object({
    title: z.string().trim().min(1).max(120),
    summary: z.string().trim().min(1).max(300),
    category: z.enum(CATEGORY_IDS),
    subcategory: z.string(),
    sources: z
      .string()
      .trim()
      .max(3000)
      .nullish()
      .transform((value) => value || null),
    authorBio: z.string().trim().min(1).max(300),
    /** "Contains financial, tax, legal or health advice". */
    containsAdvice: z.boolean(),
    articleFileId: idSchema,
    imageFileIds: z
      .array(idSchema)
      .max(MAX_IMAGES)
      .default([])
      .transform((ids) => [...new Set(ids)]),
    confirmsOwnWork: z.literal(true),
    confirmsMayPublish: z.literal(true),
    confirmationVersion: z.literal(BLOG_CONFIRMATIONS.version),
  })
  .refine(isSubcategoryOf, {
    message: "Choose a topic from this category",
    path: ["subcategory"],
  });
export type BlogSubmissionInput = z.infer<typeof BlogSubmissionInputSchema>;

/** The decision door's body; `round` is the version the reviewer read. */
export const BlogDecisionShape = {
  decision: z.enum(["CHANGES_REQUESTED", "APPROVED", "DECLINED"]),
  round: z.number().int().positive(),
  /** Shown to the expert; required for changes and a decline. */
  feedback: z.string().trim().max(4000).optional(),
  /** Never shown to the expert. */
  internalNote: z.string().trim().max(4000).optional(),
};
export type BlogDecision = z.infer<typeof BlogDecisionShape.decision>;

export const BlogSensitivityShape = { isSensitive: z.boolean() };

export const BLOG_PATH_PATTERN = /^\/blog\/[a-z0-9]+(?:-[a-z0-9]+)*$/;
export const BlogPublishShape = {
  publishedPath: z
    .string()
    .trim()
    .max(200)
    .regex(BLOG_PATH_PATTERN, "Use the article's address, like /blog/my-title"),
};

export interface BlogFileView {
  id: string;
  kind: BlogSubmissionFileKind;
  originalName: string;
  mimeType: string;
  fileSize: number;
  /** The newest version that carries this file; null until it is submitted. */
  round: number | null;
  /** Always answers an attachment; add `?format=json` for `{ signedUrl }`. */
  downloadUrl: string;
}

interface BlogSubmissionView {
  id: string;
  status: BlogSubmissionStatus;
  title: string;
  summary: string;
  category: string;
  subcategory: string;
  sources: string | null;
  authorBio: string;
  /** The version under review; an older file has a lower one. */
  round: number;
  submittedAt: string;
  decidedAt: string | null;
  feedback: string | null;
  publishedPath: string | null;
  publishedAt: string | null;
  createdAt: string;
  files: BlogFileView[];
}

/** One of the expert's own submissions; staff's note and flag are left out. */
export type ExpertBlogSubmission = BlogSubmissionView;

/** `GET /api/consultant/blog-submissions` */
export interface ExpertBlogSubmissionsResponse {
  submissions: ExpertBlogSubmission[];
  /** Uploaded and not yet submitted; removed after seven days. */
  pendingFiles: BlogFileView[];
  /** Whether a new submission would be taken now. */
  canSubmit: boolean;
  isApprovedExpert: boolean;
}

export interface StaffBlogSubmissionRow {
  id: string;
  status: BlogSubmissionStatus;
  title: string;
  category: string;
  subcategory: string;
  isSensitive: boolean;
  round: number;
  submittedAt: string;
  author: { expertProfileId: string; userId: string; name: string };
}

/** `GET /api/admin/blog-submissions` */
export interface StaffBlogSubmissionsResponse {
  submissions: StaffBlogSubmissionRow[];
  pagination: {
    total: number;
    page: number;
    limit: number;
    totalPages: number;
    hasMore: boolean;
  };
}

/** `GET /api/admin/blog-submissions/[submissionId]` */
export interface StaffBlogSubmission
  extends BlogSubmissionView, StaffBlogSubmissionRow {
  internalNote: string | null;
  decidedById: string | null;
  confirmedAt: string;
  confirmationVersion: string;
  /** Whether this viewer may approve it or clear the flag. */
  viewerIsAdmin: boolean;
}

export const BLOG_SUBMISSION_ENDPOINTS = {
  /** GET the list, POST a `BlogSubmissionInput`. */
  mine: "/api/consultant/blog-submissions",
  /** DELETE withdraws an article that is not decided yet. */
  submission: (id: string) => `/api/consultant/blog-submissions/${id}`,
  /** POST a `BlogSubmissionInput` with a new article file. */
  resubmit: (id: string) => `/api/consultant/blog-submissions/${id}/resubmit`,
  uploadUrl: "/api/consultant/blog-submissions/files/upload-url",
  commit: "/api/consultant/blog-submissions/files/commit",
  /** DELETE a file that is not submitted yet. */
  file: (id: string) => `/api/consultant/blog-submissions/files/${id}`,
  /** GET, for the owner and for staff who review. */
  download: (id: string) => `/api/uploads/blog-submissions/${id}/download`,
  /** GET with `status`, `page` and `limit`. */
  queue: "/api/admin/blog-submissions",
  /** GET the detail, PATCH a decision. */
  review: (id: string) => `/api/admin/blog-submissions/${id}`,
  sensitivity: (id: string) => `/api/admin/blog-submissions/${id}/sensitivity`,
  publish: (id: string) => `/api/admin/blog-submissions/${id}/publish`,
} as const;
