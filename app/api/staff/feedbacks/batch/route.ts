/**
 * POST /api/staff/feedbacks/batch: mark up to 25 feedback as seen. Each goes
 * through the single-feedback write and answers with its own outcome.
 */

import * as Sentry from "@sentry/nextjs";
import { NextResponse, type NextRequest } from "next/server";

import { requireBackofficeSurface } from "@/lib/auth-helpers";
import { runFeedbackBatch } from "@/lib/backoffice/feedback-status";
import { opsActorOf } from "@/lib/backoffice/ops-action-log";
import { feedbackBatchSchema } from "@/schemas/backoffice/feedback";

export async function POST(req: NextRequest) {
  const auth = await requireBackofficeSurface("feedback.manage");
  if (auth.error) return auth.error;
  const parsed = feedbackBatchSchema.safeParse(
    await req.json().catch(() => null),
  );
  if (!parsed.success) {
    return NextResponse.json(
      { error: "Choose between 1 and 25 feedback to mark as seen." },
      { status: 400 },
    );
  }
  try {
    const results = await runFeedbackBatch(
      opsActorOf(auth.session),
      parsed.data,
    );
    return NextResponse.json(
      { results },
      { headers: { "Cache-Control": "private, no-store" } },
    );
  } catch (error) {
    Sentry.captureException(
      error instanceof Error ? error : new Error(String(error)),
      { tags: { subsystem: "staff" } },
    );
    return NextResponse.json(
      { error: "Failed to update feedback" },
      { status: 500 },
    );
  }
}
