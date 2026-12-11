import * as z from "zod";

import { putFileWithProgress } from "@/lib/documents/direct-upload";
import { errorMessageFromBody } from "@/lib/fetch-helpers";

/**
 * Browser side of the verification upload: presign, PUT the file straight to
 * storage with progress, then commit so the server checks its bytes.
 */

const PresignSchema = z.object({
  uploadUrl: z.string().url(),
  storagePath: z.string().min(1),
  mimeType: z.string().min(1),
});

const CommittedSchema = z.object({
  success: z.literal(true),
  data: z.object({
    id: z.string().min(1),
    fileName: z.string(),
    originalName: z.string(),
    fileSize: z.number(),
    mimeType: z.string(),
    fileUrl: z.string(),
    storagePath: z.string(),
    description: z
      .string()
      .nullable()
      .transform((d) => d ?? undefined),
    status: z.literal("uploaded"),
    isOnboardingUpload: z.boolean(),
  }),
});
type CommittedVerificationDocument = z.infer<typeof CommittedSchema>["data"];

async function postJson(url: string, body: unknown): Promise<unknown> {
  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const json: unknown = await res.json().catch(() => null);
  if (!res.ok) throw new Error(errorMessageFromBody(json, "Upload failed"));
  return json;
}

/** One commit call; null when a 5xx, no answer or an unreadable body may hide a saved row. */
async function sendCommit(
  body: unknown,
  last: boolean,
): Promise<CommittedVerificationDocument | null> {
  const res = await fetch("/api/verification/documents/commit", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  }).catch((error: unknown) => {
    if (last) throw error;
    return null;
  });
  if (!res) return null;
  const json: unknown = await res.json().catch(() => null);
  const committed = CommittedSchema.safeParse(json);
  if (res.ok && committed.success) return committed.data.data;
  if (last || (res.status >= 400 && res.status < 500)) {
    throw new Error(errorMessageFromBody(json, "Upload failed"));
  }
  return null;
}

/** Uploads one verification document; `onboarding` lets the wizard upload before its profile exists. */
export async function uploadVerificationDocument(
  file: File,
  options: { onboarding: boolean; onProgress?: (percent: number) => void },
): Promise<CommittedVerificationDocument> {
  const presign = PresignSchema.safeParse(
    await postJson("/api/verification/documents/upload-url", {
      originalName: file.name,
      mimeType: file.type,
      fileSize: file.size,
      onboarding: options.onboarding,
    }),
  );
  if (!presign.success) throw new Error("Upload failed");

  try {
    await putFileWithProgress(
      presign.data.uploadUrl,
      file,
      presign.data.mimeType,
      options.onProgress,
    );
  } catch {
    throw new Error("The upload didn't reach storage. Try again.");
  }

  const commit = {
    storagePath: presign.data.storagePath,
    originalName: file.name,
    mimeType: file.type,
    onboarding: options.onboarding,
  };
  const document =
    (await sendCommit(commit, false)) ?? (await sendCommit(commit, true));
  if (!document) throw new Error("Upload failed");
  return document;
}
