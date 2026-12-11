import * as z from "zod";

import { MAX_FILE_BYTES } from "@/lib/documents/file-policy";

/**
 * The wire contract of `/api/user/certifications/[id]/file`, shared by the
 * routes and the certification uploader. Client-safe.
 */

const CERTIFICATE_FILE_MIME_TYPES = [
  "application/pdf",
  "image/jpeg",
  "image/jpg",
  "image/png",
  "image/webp",
] as const;
export const CERTIFICATE_FILE_MAX_BYTES = MAX_FILE_BYTES;
export const CERTIFICATE_FILE_ACCEPT = CERTIFICATE_FILE_MIME_TYPES.join(",");
export const CERTIFICATE_FILE_TYPES_LABEL = "PDF, JPEG, PNG or WebP";

const declared = {
  originalName: z.string().trim().min(1).max(255),
  mimeType: z.enum(CERTIFICATE_FILE_MIME_TYPES),
};

export const CertificateUploadUrlRequestSchema = z.object({
  ...declared,
  fileSize: z.number().int().positive().max(CERTIFICATE_FILE_MAX_BYTES),
});
export type CertificateUploadUrlRequest = z.infer<
  typeof CertificateUploadUrlRequestSchema
>;

export const CertificateUploadUrlResponseSchema = z.object({
  uploadUrl: z.string().url(),
  storagePath: z.string().min(1),
  mimeType: z.string().min(1),
});

export const CertificateCommitRequestSchema = z.object({
  ...declared,
  storagePath: z.string().trim().min(1).max(512),
});
export type CertificateCommitRequest = z.infer<
  typeof CertificateCommitRequestSchema
>;

/** What the owner's settings show about a certificate file; never its storage path. */
export const CertificateFileViewSchema = z.object({
  originalName: z.string(),
  mimeType: z.string(),
  sizeBytes: z.number().int().nonnegative(),
});
export type CertificateFileView = z.infer<typeof CertificateFileViewSchema>;

export const CertificateCommitResponseSchema = z.object({
  file: CertificateFileViewSchema,
});

/** The access-checked link to a certificate file; it answers a 60-second signed redirect. */
export function certificateFileUrl(certificationId: string): string {
  return `/api/user/certifications/${encodeURIComponent(certificationId)}/file`;
}

/** The refusal a file would get before any request is made; null when it may be uploaded. */
export function checkCertificateFile(file: {
  type: string;
  size: number;
}): "UNSUPPORTED_FILE_TYPE" | "FILE_TOO_LARGE" | "FILE_MISSING" | null {
  const types: readonly string[] = CERTIFICATE_FILE_MIME_TYPES;
  if (!types.includes(file.type)) return "UNSUPPORTED_FILE_TYPE";
  if (file.size > CERTIFICATE_FILE_MAX_BYTES) return "FILE_TOO_LARGE";
  if (file.size <= 0) return "FILE_MISSING";
  return null;
}
