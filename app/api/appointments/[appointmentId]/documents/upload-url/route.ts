import { NextResponse } from "next/server";

import prisma from "@/lib/prisma";
import { requireApiAuth } from "@/lib/auth-helpers";
import { applyRateLimit, documentUploadUrlLimiter } from "@/lib/rate-limit";
import { generateStorageFileName } from "@/lib/supabase-storage-core";
import { signStagedUpload } from "@/lib/storage/upload-staging";
import {
  FileRouteError,
  answerFileRoute,
  parseJsonBody,
} from "@/lib/documents/api-error";
import { checkDocumentThreadSlot } from "@/lib/documents/document-review";
import {
  UploadUrlRequestSchema,
  checkDeclaredFile,
  documentFolder,
  requireWritableParty,
} from "@/lib/documents/upload-pipeline";

type RouteContext = { params: Promise<{ appointmentId: string }> };

/** Mints a staging upload URL, which cannot replace an existing object, after the checks the commit repeats under the booking lock. */
export async function POST(request: Request, { params }: RouteContext) {
  return answerFileRoute(async () => {
    const auth = await requireApiAuth();
    if (auth.error) return auth.error;
    const limited = await applyRateLimit(
      documentUploadUrlLimiter,
      auth.session.user.id,
    );
    if (limited) return limited;

    const { appointmentId } = await params;
    const body = await parseJsonBody(request, UploadUrlRequestSchema);
    const mimeType = checkDeclaredFile(body);

    const party = await requireWritableParty(
      prisma,
      appointmentId,
      auth.session.user.id,
    );
    const parentDocumentId = body.parentDocumentId ?? null;
    if (party.role === "expert" && parentDocumentId) {
      // An expert reply file; the review route allocates its version.
      const parent = await prisma.appointmentDocument.count({
        where: {
          id: parentDocumentId,
          appointmentId,
          deletedAt: null,
          uploadedByRole: "CONSULTEE",
        },
      });
      if (parent === 0) throw new FileRouteError("INVALID_THREAD_PARENT");
    } else {
      const slot = await checkDocumentThreadSlot(prisma, {
        appointmentId,
        parentDocumentId,
        uploadedByRole: party.role === "expert" ? "CONSULTANT" : "CONSULTEE",
      });
      if (!slot.ok) throw new FileRouteError(slot.code);
    }

    const storagePath = `${documentFolder(party)}/${generateStorageFileName(mimeType)}`;
    const signed = await signStagedUpload(
      "documents",
      storagePath,
      "document-upload-url",
    );
    if (!signed) throw new FileRouteError("STORAGE_UNAVAILABLE");

    return NextResponse.json(
      { uploadUrl: signed.signedUrl, storagePath, mimeType },
      { headers: { "Cache-Control": "private, no-store" } },
    );
  });
}
