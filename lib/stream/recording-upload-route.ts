import "server-only";

import { z } from "zod";

import { getSession } from "@/lib/auth-server";
import { fileApiError } from "@/lib/documents/api-error";
import prisma from "@/lib/prisma";
import { applyRateLimit, streamApiLimiter } from "@/lib/rate-limit";
import {
  findOwnUpload,
  type UploadSession,
} from "@/lib/storage/multipart-upload";

const uploadIdSchema = z.string().min(1).max(64);

/** A signed-in host under the Stream API limit, or the response that refuses the call. */
export async function authorizeUploadCaller(): Promise<
  { userId: string } | { response: Response }
> {
  const session = await getSession();
  if (!session?.user?.id) return { response: fileApiError("UNAUTHORIZED") };
  if (!session.user.consultantProfileId) {
    return { response: fileApiError("FORBIDDEN") };
  }
  const limited = await applyRateLimit(
    streamApiLimiter,
    `recording-upload:${session.user.id}`,
  );
  if (limited) return { response: limited };
  return { userId: session.user.id };
}

/** The caller's own upload named by the route, or the refusal; another host's id reads as not found. */
export async function authorizeOwnUpload(
  params: Promise<{ uploadId: string }>,
): Promise<{ userId: string; upload: UploadSession } | { response: Response }> {
  const caller = await authorizeUploadCaller();
  if ("response" in caller) return caller;
  const parsed = uploadIdSchema.safeParse((await params).uploadId);
  if (!parsed.success) return { response: fileApiError("NOT_FOUND") };
  const upload = await findOwnUpload(prisma, parsed.data, caller.userId);
  if (!upload) return { response: fileApiError("NOT_FOUND") };
  return { userId: caller.userId, upload };
}
