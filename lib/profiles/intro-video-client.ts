import { putFileWithProgress, sendCommit } from "@/lib/documents/direct-upload";
import { probeLocalFile } from "@/lib/storage/multipart-client";
import {
  INTRO_VIDEO_CONTENT_TYPE,
  IntroVideoCommitResponseSchema,
  IntroVideoErrorSchema,
  IntroVideoUploadUrlResponseSchema,
  introVideoErrorMessage,
  judgeIntroVideo,
  type IntroVideoCommitResponse,
  type IntroVideoError,
} from "./intro-video-contract";

/**
 * Browser side of the intro video upload: probe the file locally (advisory),
 * presign, PUT the bytes straight to storage with progress, then commit so the
 * server probes the stored object. Every refusal is thrown as an `IntroVideoUploadError`.
 */

type IntroVideoStage =
  | { kind: "checking" }
  | { kind: "uploading"; percent: number }
  | { kind: "verifying" };

/** Codes a retry of the same file can get past. */
const RETRYABLE = new Set<IntroVideoError["code"]>([
  "VIDEO_NOT_UPLOADED",
  "STORAGE_UNAVAILABLE",
  "SERVER_ERROR",
]);

export class IntroVideoUploadError extends Error {
  readonly code: IntroVideoError["code"];
  readonly retryable: boolean;

  constructor(refusal: Pick<IntroVideoError, "code" | "reason" | "codec">) {
    super(introVideoErrorMessage(refusal));
    this.name = "IntroVideoUploadError";
    this.code = refusal.code;
    this.retryable = RETRYABLE.has(refusal.code);
  }
}

async function answer(request: Promise<Response>): Promise<unknown> {
  let res: Response;
  try {
    res = await request;
  } catch {
    throw new IntroVideoUploadError({ code: "SERVER_ERROR" });
  }
  const json: unknown = await res.json().catch(() => null);
  if (res.ok) return json;
  const parsed = IntroVideoErrorSchema.safeParse(json);
  throw new IntroVideoUploadError(
    parsed.success ? parsed.data : { code: "SERVER_ERROR" },
  );
}

const send = (url: string, init: RequestInit) => answer(fetch(url, init));

const postJson = (url: string, body: unknown) =>
  send(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });

/** Uploads and commits `file` as the caller's intro video. */
export async function uploadIntroVideo(
  file: File,
  onStage: (stage: IntroVideoStage) => void,
): Promise<IntroVideoCommitResponse> {
  if (file.type !== INTRO_VIDEO_CONTENT_TYPE) {
    throw new IntroVideoUploadError({ code: "VIDEO_TYPE_UNSUPPORTED" });
  }
  onStage({ kind: "checking" });
  const probe = await probeLocalFile(file).catch(() => null);
  // An unreadable local file is left to the server's authoritative probe.
  const refusal = probe ? judgeIntroVideo(probe, file.size) : null;
  if (refusal) throw new IntroVideoUploadError(refusal);

  onStage({ kind: "uploading", percent: 0 });
  const presign = IntroVideoUploadUrlResponseSchema.safeParse(
    await postJson("/api/consultant/intro-video/upload-url", {
      mimeType: INTRO_VIDEO_CONTENT_TYPE,
      sizeBytes: file.size,
    }),
  );
  if (!presign.success)
    throw new IntroVideoUploadError({ code: "SERVER_ERROR" });

  try {
    await putFileWithProgress(
      presign.data.signedUrl,
      file,
      INTRO_VIDEO_CONTENT_TYPE,
      (percent) => onStage({ kind: "uploading", percent }),
    );
  } catch {
    throw new IntroVideoUploadError({ code: "VIDEO_NOT_UPLOADED" });
  }

  onStage({ kind: "verifying" });
  const committed = IntroVideoCommitResponseSchema.safeParse(
    await answer(
      sendCommit("/api/consultant/intro-video/commit", {
        path: presign.data.path,
      }),
    ),
  );
  if (!committed.success) {
    throw new IntroVideoUploadError({ code: "SERVER_ERROR" });
  }
  return committed.data;
}

/** Removes the caller's uploaded intro video. */
export async function removeIntroVideo(): Promise<void> {
  await send("/api/consultant/intro-video", { method: "DELETE" });
}
