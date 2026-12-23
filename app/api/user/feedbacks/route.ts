import prisma from "lib/prisma";
import { NextRequest, NextResponse } from "next/server";
import { notifyFeedbackReceived } from "@/lib/novu";
import { flushNotificationsAfter } from "@/lib/novu/stage-then-attempt";
import { CreateFeedbackSchema } from "@/schemas/feedbacks";
import { spamLimiter, applyRateLimit } from "@/lib/rate-limit";

import { getSession } from "@/lib/auth-server";
import { supportError } from "@/lib/api/support-http";
import { assertBodySize } from "@/lib/validation/limits";
import { reportSentryError } from "@/lib/observability/report";
import { readJsonBody } from "@/lib/api/parse";
import { PLATFORM_FEEDBACK_CATEGORY_LABEL } from "@/lib/labels/session-labels";
export async function GET() {
  try {
    const session = await getSession();
    if (!session?.user?.id) {
      return NextResponse.json(
        { error: "You must be logged in to access your feedback" },
        { status: 401 },
      );
    }

    const feedbacks = await prisma.platformFeedback.findMany({
      where: {
        userId: session.user.id,
      },
      orderBy: {
        createdAt: "desc",
      },
    });

    return NextResponse.json(feedbacks);
  } catch (error) {
    reportSentryError(error, {
      subsystem: "feedback",
      op: "feedback.list",
      expected: false,
    });
    return NextResponse.json(
      {
        error: "An unexpected error occurred while fetching your feedback",
      },
      { status: 500 },
    );
  }
}

export async function POST(req: NextRequest) {
  try {
    const session = await getSession();
    if (!session?.user?.id) {
      return NextResponse.json(
        { error: "You must be logged in to submit feedback" },
        { status: 401 },
      );
    }

    // Rate limit: 5 feedbacks per hour per user
    const rl = await applyRateLimit(
      spamLimiter,
      `feedbacks:${session.user.id}`,
    );
    if (rl) return rl;

    // #831 — cap request body before parsing
    const tooLarge = assertBodySize(req);
    if (tooLarge) return tooLarge;

    const read = await readJsonBody(req);
    if (read.error) return read.error;
    const body = read.body;
    const result = CreateFeedbackSchema.safeParse(body);
    if (!result.success) {
      return supportError({
        status: 400,
        code: "VALIDATION_FAILED",
        detail: result.error.flatten(),
        context: { route: "user.feedbacks", action: "create" },
      });
    }
    const validatedData = result.data;

    const operators = await prisma.user.findMany({
      where: { role: { in: ["STAFF", "ADMIN"] } },
      select: { id: true, role: true },
    });
    // Each role reads its own queue, so each gets a bell of its own.
    const queues = [
      { role: "ADMIN", dashboardUrl: "/dashboard/admin/feedback" },
      { role: "STAFF", dashboardUrl: "/dashboard/staff/feedback" },
    ].map(({ role, dashboardUrl }) => ({
      dashboardUrl,
      userIds: operators.filter((u) => u.role === role).map((u) => u.id),
    }));

    const { feedback, bells } = await prisma.$transaction(async (tx) => {
      const created = await tx.platformFeedback.create({
        data: {
          title: validatedData.title,
          description: validatedData.description,
          rating: validatedData.rating,
          category: validatedData.category,
          user: { connect: { id: session.user.id } },
        },
      });
      const staged = [];
      for (const { userIds, dashboardUrl } of queues) {
        staged.push(
          ...(await notifyFeedbackReceived(
            userIds,
            {
              feedbackId: created.id,
              userName: session.user.name || "Someone",
              category: PLATFORM_FEEDBACK_CATEGORY_LABEL[created.category],
              message: created.description || created.title || "New feedback",
              dashboardUrl,
            },
            { tx, entityRef: `feedback:${created.id}` },
          )),
        );
      }
      return { feedback: created, bells: staged.map((r) => r.staged) };
    });
    await flushNotificationsAfter({ bells }, "user.feedback.create");

    return NextResponse.json(feedback, { status: 201 });
  } catch (error) {
    reportSentryError(error, {
      subsystem: "feedback",
      op: "feedback.create",
      expected: false,
    });
    return NextResponse.json(
      {
        error: "An unexpected error occurred while submitting your feedback",
      },
      { status: 500 },
    );
  }
}
