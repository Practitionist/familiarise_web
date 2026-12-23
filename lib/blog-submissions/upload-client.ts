import { putFileWithProgress } from "@/lib/documents/direct-upload";
import { errorMessageFromBody } from "@/lib/fetch-helpers";
import {
  BLOG_SUBMISSION_ENDPOINTS,
  BlogFileUploadUrlResponseSchema,
  type BlogFileView,
} from "./contract";

/** Browser side of a blog file upload: presign, PUT straight to storage with progress, then commit. */

const FAILED = "The upload failed. Try again.";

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
    throw new Error(errorMessageFromBody(json, FAILED));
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
  if (!res.ok) throw new Error(errorMessageFromBody(json, FAILED));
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
