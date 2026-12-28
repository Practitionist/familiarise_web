import * as Sentry from "@sentry/nextjs";
import { NextRequest, NextResponse } from "next/server";
import prisma from "lib/prisma";

import { malformedIdResponse } from "@/lib/api/parse";
import { requireBackofficeSurface } from "@/lib/auth-helpers";
import { setFeedbackStatus } from "@/lib/backoffice/feedback-status";
import { opsActorOf } from "@/lib/backoffice/ops-action-log";
import { PatchFeedbackSchema } from "@/schemas/moderation";

const patchFeedbackSchema = PatchFeedbackSchema.strict();

export async function GET(
  req: NextRequest,
  { params }: { params: Promise<{ feedbackId: string }> },
) {
  try {
    const auth = await requireBackofficeSurface("feedback.manage");
    if (auth.error) return auth.error;

    const { feedbackId } = await params;
    const malformed = malformedIdResponse(feedbackId);
    if (malformed) return malformed;

    const feedback = await prisma.platformFeedback.findUnique({
      where: { id: feedbackId },
      include: {
        user: {
          select: {
            id: true,
            name: true,
            email: true,
            image: true,
            phone: true,
            createdAt: true,
          },
        },
      },
    });

    if (!feedback) {
      return NextResponse.json(
        { error: "Feedback not found" },
        { status: 404 },
      );
    }

    return NextResponse.json(feedback);
  } catch (error) {
    Sentry.captureException(
      error instanceof Error ? error : new Error(String(error)),
      { tags: { subsystem: "staff" } },
    );
    console.error("Error fetching feedback:", error);
    return NextResponse.json(
      { error: "Failed to fetch feedback" },
      { status: 500 },
    );
  }
}

export async function PATCH(
  req: NextRequest,
  { params }: { params: Promise<{ feedbackId: string }> },
) {
  try {
    const auth = await requireBackofficeSurface("feedback.manage");
    if (auth.error) return auth.error;

    const { feedbackId } = await params;
    const malformed = malformedIdResponse(feedbackId);
    if (malformed) return malformed;
    const parsed = patchFeedbackSchema.safeParse(
      await req.json().catch(() => null),
    );
    if (!parsed.success) {
      return NextResponse.json({ error: "Invalid status" }, { status: 400 });
    }

    const result = await setFeedbackStatus(
      opsActorOf(auth.session),
      feedbackId,
      parsed.data.status,
    );

    if (result.kind === "not_found") {
      return NextResponse.json(
        { error: "Feedback not found" },
        { status: 404 },
      );
    }

    if (result.kind === "conflict") {
      return NextResponse.json(
        { error: "Feedback status was modified concurrently" },
        { status: 409 },
      );
    }

    return NextResponse.json(result.feedback);
  } catch (error) {
    Sentry.captureException(
      error instanceof Error ? error : new Error(String(error)),
      { tags: { subsystem: "staff" } },
    );
    console.error("Error updating feedback:", error);
    return NextResponse.json(
      { error: "Failed to update feedback" },
      { status: 500 },
    );
  }
}
