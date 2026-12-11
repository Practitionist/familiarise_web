import { NextRequest, NextResponse } from "next/server";
import * as z from "zod";
import { getSession } from "@/lib/auth-server";
import { apiError } from "@/lib/errors";
import { readJsonBody } from "@/lib/api/parse";
import { removeImage } from "@/lib/storage/image-upload";
import {
  canManagePlanImage,
  imageUploadError,
} from "@/lib/storage/image-upload-access";
import { PLAN_IMAGE_TYPES } from "@/lib/storage/image-upload-policy";

const planImageSchema = z.object({
  planType: z.enum(PLAN_IMAGE_TYPES),
  planId: z.string().min(1),
});

/** Removes a plan's or product's cover object and clears its column; the owner only. */
export async function DELETE(request: NextRequest) {
  try {
    const session = await getSession();
    if (!session?.user?.id) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const read = await readJsonBody(request);
    if (read.error) return read.error;
    const parseResult = planImageSchema.safeParse(read.body);
    if (!parseResult.success) {
      return NextResponse.json(
        { error: "Invalid request body", details: parseResult.error.format() },
        { status: 400 },
      );
    }

    const { planType, planId } = parseResult.data;
    if (!(await canManagePlanImage(planType, planId, session.user.id))) {
      return NextResponse.json(
        { error: "You don't have permission to modify this plan" },
        { status: 403 },
      );
    }

    const removed = await removeImage({
      target: "PLAN_COVER",
      planType,
      planId,
      userId: session.user.id,
    });
    if (!removed.ok) return imageUploadError(removed.code, "PLAN_COVER");

    return NextResponse.json({ success: true }, { status: 200 });
  } catch (error) {
    return apiError({
      tag: "[PlanImage.DELETE]",
      error,
      subsystem: "bookings",
    });
  }
}
