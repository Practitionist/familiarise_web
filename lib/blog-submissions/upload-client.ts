import { putFileWithProgress } from "@/lib/documents/direct-upload";
import type { FileErrorCode } from "@/lib/documents/file-errors";
import { apiErrorSchema, errorMessageFromBody } from "@/lib/fetch-helpers";
import {
  BLOG_SUBMISSION_ENDPOINTS,
  BlogFileUploadUrlResponseSchema,
  type BlogFileView,
} from "./contract";

/** Browser side of a blog file upload: presign, PUT straight to storage with progress, then commit. */

const FAILED = "The upload failed. Try again.";

const REFUSALS: Partial<Record<FileErrorCode, string>> = {
  FORBIDDEN: "Only an approved expert can add files.",
  FILE_TOO_LARGE: "This file is too large.",
  UNSUPPORTED_FILE_TYPE:
    "The content does not match the file type. Save the file again in an accepted format.",
  DOCUMENT_LIMIT_REACHED:
    "You have too many unsent files. Remove one you don't need, then try again.",
  STORAGE_UNAVAILABLE: "File storage is unavailable. Try again in a minute.",
  STORAGE_MISSING: "The upload didn't reach storage. Try again.",
};

/** A file route answers `{ code, message }`, the rate limiter `{ error }`. */
export function blogFileRefusal(body: unknown, fallback: string): string {
  const parsed = apiErrorSchema.safeParse(body);
  const code = parsed.success ? parsed.data.code : undefined;
  return (
    (code && REFUSALS[code as FileErrorCode]) ||
    errorMessageFromBody(body, fallback)
  );
}

async function postJson(url: string, body: unknown): Promise<Response> {
  return fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

/** One commit call; null when a 5xx or no answer may hide a saved row, so one retry is safe. */
async function sendCommit(
  body: unknown,
  last: boolean,
): Promise<BlogFileView | null> {
  const res = await postJson(BLOG_SUBMISSION_ENDPOINTS.commit, body).catch(
    (error: unknown) => {
      if (last) throw error;
      return null;
    },
  );
  if (!res) return null;
  const json: unknown = await res.json().catch(() => null);
  if (res.ok) return json as BlogFileView;
  if (last || res.status < 500) {
    throw new Error(blogFileRefusal(json, FAILED));
  }
  return null;
}

export async function uploadBlogFile(
  kind: BlogFileView["kind"],
  file: File,
  onProgress: (percent: number) => void,
): Promise<BlogFileView> {
  const res = await postJson(BLOG_SUBMISSION_ENDPOINTS.uploadUrl, {
    kind,
    originalName: file.name,
    fileSize: file.size,
  });
  const json: unknown = await res.json().catch(() => null);
  if (!res.ok) throw new Error(blogFileRefusal(json, FAILED));
  const presign = BlogFileUploadUrlResponseSchema.safeParse(json);
  if (!presign.success) throw new Error(FAILED);
  try {
    await putFileWithProgress(
      presign.data.uploadUrl,
      file,
      presign.data.mimeType,
      onProgress,
    );
  } catch {
    throw new Error("The upload didn't reach storage. Try again.");
  }
  const commit = {
    kind,
    originalName: file.name,
    storagePath: presign.data.storagePath,
  };
  const saved =
    (await sendCommit(commit, false)) ?? (await sendCommit(commit, true));
  if (!saved) throw new Error(FAILED);
  return saved;
}
