import * as Sentry from "@sentry/nextjs";
import { NextResponse, type NextRequest } from "next/server";
import prisma from "@/lib/prisma";
import { requireApiAuth } from "@/lib/auth-helpers";
import { readJsonBody } from "@/lib/api/parse";
import { applyRateLimit, spamLimiter } from "@/lib/rate-limit";
import { createGrievanceCaseTx } from "@/lib/support/create-ticket";
import { PRIVACY_COMPLAINT_CATEGORY } from "@/lib/support/case-topic";
import { PrivacyComplaintSchema } from "@/schemas/privacy-complaint";

/**
 * A signed-in person's privacy complaint: a personal support case of its own, answered from
 * the staff queue and followed from the filer's support cases list.
 */
export async function POST(req: NextRequest) {
  const auth = await requireApiAuth();
  if (auth.error) return auth.error;
  const userId = auth.session.user.id;

  const limited = await applyRateLimit(spamLimiter, `grievance:${userId}`);
  if (limited) return limited;

  try {
    const read = await readJsonBody(req);
    if (read.error) return read.error;
    const parsed = PrivacyComplaintSchema.safeParse(read.body);
    if (!parsed.success) {
      return NextResponse.json(
        { error: parsed.error.issues[0]?.message ?? "Invalid request" },
        { status: 400 },
      );
    }

    const { subject, description } = parsed.data;
    const supportCase = await prisma.$transaction((tx) =>
      createGrievanceCaseTx(tx, {
        category: PRIVACY_COMPLAINT_CATEGORY,
        ownerId: userId,
        title: subject,
        description,
        message: {
          authorUserId: userId,
          body: description,
          metadata: { origin: "privacy-complaint" },
        },
      }),
    );

    return NextResponse.json(
      { referenceNumber: supportCase.referenceNumber },
      { status: 201 },
    );
  } catch (error) {
    Sentry.captureException(
      error instanceof Error ? error : new Error(String(error)),
      { tags: { subsystem: "compliance" } },
    );
    console.error("Grievance intake error:", error);
    return NextResponse.json(
      { error: "Failed to file grievance" },
      { status: 500 },
    );
  }
}
