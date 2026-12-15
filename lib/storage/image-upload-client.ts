import { putFileWithProgress } from "@/lib/documents/direct-upload";
import { ApiResponseError, apiErrorSchema } from "@/lib/fetch-helpers";
import {
  ImageCommitResponseSchema,
  ImageUploadUrlResponseSchema,
  checkImageFile,
  imageUploadErrorMessage,
  type ImageSubject,
  type ImageUploadErrorCode,
  type ImageUploadTarget,
} from "./image-upload-policy";

/**
 * Browser side of the image upload: check the file, presign, PUT the bytes
 * straight to storage with progress, then commit so the server checks them.
 * Every refusal is thrown as an `ApiResponseError` carrying its sentence.
 */

export type ImageUploadProgress =
  | { kind: "uploading"; percent: number }
  | { kind: "checking" }
  | { kind: "rejected"; message: string };

function refusal(
  code: ImageUploadErrorCode,
  target: ImageUploadTarget,
  status: number,
): ApiResponseError {
  return new ApiResponseError(imageUploadErrorMessage(code, target), {
    status,
    code,
    fromServerBody: true,
  });
}

async function postImageJson(url: string, body: unknown): Promise<unknown> {
  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const json: unknown = await res.json().catch(() => null);
  if (res.ok) return json;
  const parsed = apiErrorSchema.safeParse(json);
  const message = parsed.success ? parsed.data.error : undefined;
  throw new ApiResponseError(message ?? "Couldn't save the image.", {
    status: res.status,
    code: parsed.success ? parsed.data.code : undefined,
    fromServerBody: message !== undefined,
    body: json,
  });
}

/** Uploads and commits one image for `subject`; resolves to its public URL. */
export async function uploadImage(
  subject: ImageSubject,
  file: File,
  onProgress: (progress: ImageUploadProgress) => void,
): Promise<string> {
  try {
    const precheck = checkImageFile(subject.target, file);
    if (precheck) throw refusal(precheck, subject.target, 400);

    onProgress({ kind: "uploading", percent: 0 });
    const presign = ImageUploadUrlResponseSchema.safeParse(
      await postImageJson("/api/uploads/image/upload-url", {
        ...subject,
        mimeType: file.type,
        sizeBytes: file.size,
      }),
    );
    if (!presign.success) throw refusal("SERVER_ERROR", subject.target, 500);

    try {
      await putFileWithProgress(
        presign.data.signedUrl,
        file,
        presign.data.mimeType,
        (percent) => onProgress({ kind: "uploading", percent }),
      );
    } catch {
      throw refusal("IMAGE_NOT_UPLOADED", subject.target, 502);
    }

    onProgress({ kind: "checking" });
    const committed = ImageCommitResponseSchema.safeParse(
      await postImageJson("/api/uploads/image/commit", {
        ...subject,
        path: presign.data.path,
      }),
    );
    if (!committed.success) throw refusal("SERVER_ERROR", subject.target, 500);
    return committed.data.url;
  } catch (error) {
    onProgress({
      kind: "rejected",
      message:
        error instanceof Error ? error.message : "Couldn't save the image.",
    });
    throw error;
  }
}
