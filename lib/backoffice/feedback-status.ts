import type { PlatformFeedbackStatus } from "@prisma/client";

import prisma from "@/lib/prisma";
import { feedbackStateOf } from "@/lib/backoffice/feedback-states";
import {
  recordOpsAction,
  type OpsActor,
} from "@/lib/backoffice/ops-action-log";
import { NO_REASON_GIVEN } from "@/lib/backoffice/ops-reason";
import { goHref } from "@/lib/dashboard/go";
import { stageFeedbackUpdateEmail } from "@/lib/email/senders/people";
import { PLATFORM_FEEDBACK_STATUS_LABEL } from "@/lib/labels/session-labels";
import { stageBell } from "@/lib/novu/stage-bell";
import { flushNotificationsAfter } from "@/lib/novu/stage-then-attempt";
import { NOVU_WORKFLOWS } from "@/lib/novu/workflows";
import { reportSentryError } from "@/lib/observability/report";
import type {
  FeedbackBatch,
  FeedbackBatchResult,
} from "@/schemas/backoffice/feedback";

const FEEDBACK_WITH_AUTHOR = {
  user: { select: { id: true, name: true, email: true, image: true } },
} as const;

/**
 * Moves one feedback to `nextStatus` and tells its author. The write only lands
 * while the row still holds `expectedStatus`, or the status just read when the
 * caller names none; a row that holds another status answers `conflict`. The
 * audit row and the author's bell are written in the same transaction; the email
 * and both attempts follow the commit.
 */
export async function setFeedbackStatus(
  actor: OpsActor,
  feedbackId: string,
  nextStatus: PlatformFeedbackStatus,
  expectedStatus?: PlatformFeedbackStatus,
) {
  const result = await prisma.$transaction(async (tx) => {
    const existing = await tx.platformFeedback.findUnique({
      where: { id: feedbackId },
      select: { id: true, status: true, userId: true, title: true },
    });
    if (!existing) {
      return { kind: "not_found" as const };
    }

    if (expectedStatus !== undefined && existing.status !== expectedStatus) {
      return { kind: "conflict" as const };
    }

    if (existing.status !== nextStatus) {
      const updated = await tx.platformFeedback.updateMany({
        where: { id: feedbackId, status: existing.status },
        data: { status: nextStatus },
      });
      if (updated.count === 0) {
        return { kind: "conflict" as const };
      }
    }

    const statusChanged = existing.status !== nextStatus;
    if (statusChanged) {
      await recordOpsAction(tx, {
        actorUserId: actor.userId,
        actorRole: actor.role,
        surface: "feedback.manage",
        action: "feedback.status",
        targetKind: "PlatformFeedback",
        targetId: feedbackId,
        reason: NO_REASON_GIVEN,
        before: { status: existing.status },
        after: { status: nextStatus },
      });
    }
    const dashboardUrl = goHref("auto", "support/feedback");
    const stagedBell = statusChanged
      ? await stageBell(tx, {
          workflowId: NOVU_WORKFLOWS.PLATFORM_FEEDBACK_UPDATE,
          recipients: [existing.userId],
          payload: {
            feedbackId,
            status: nextStatus,
            dashboardUrl,
          },
          dedupeKey: `platform-feedback:${feedbackId}:${existing.status}->${nextStatus}:${Date.now()}`,
        })
      : null;

    const feedback = await tx.platformFeedback.findUniqueOrThrow({
      where: { id: feedbackId },
      include: FEEDBACK_WITH_AUTHOR,
    });

    return {
      kind: "ok" as const,
      feedback,
      stagedBell,
      emailArgs: statusChanged
        ? {
            feedbackId,
            userId: existing.userId,
            title: existing.title ?? undefined,
            statusLabel:
              PLATFORM_FEEDBACK_STATUS_LABEL[nextStatus].toLowerCase(),
            dashboardUrl,
          }
        : null,
    };
  });

  if (result.kind !== "ok") return result;

  const stagedEmails = result.emailArgs
    ? await stageFeedbackUpdateEmail(prisma, result.emailArgs).catch((err) => {
        console.error("[staff.feedback] email stage failed:", err);
        return [];
      })
    : [];

  await flushNotificationsAfter(
    {
      bells: [result.stagedBell],
      emails: [
        {
          rows: stagedEmails,
          emailType: "PLATFORM_FEEDBACK_UPDATE",
        },
      ],
    },
    "staff.feedback.patch",
  );

  return { kind: "ok" as const, feedback: result.feedback };
}

/**
 * Marks each chosen feedback as seen in turn through the single-feedback write.
 * Only feedback that is still new when its own write runs moves; one that is
 * refused or fails does not stop the rest.
 */
export async function runFeedbackBatch(
  actor: OpsActor,
  batch: FeedbackBatch,
): Promise<FeedbackBatchResult[]> {
  const ids = [...new Set(batch.ids)];
  const rows = await prisma.platformFeedback.findMany({
    where: { id: { in: ids } },
    select: { id: true, title: true, status: true },
  });
  const byId = new Map(rows.map((row) => [row.id, row]));
  const results: FeedbackBatchResult[] = [];
  const failures: unknown[] = [];

  for (const id of ids) {
    const row = byId.get(id);
    if (!row) {
      results.push({
        id,
        title: null,
        ok: false,
        error: "This feedback no longer exists.",
      });
      continue;
    }
    if (feedbackStateOf(row.status) !== "new") {
      results.push({
        id,
        title: row.title,
        ok: false,
        error: "Already seen or done.",
      });
      continue;
    }
    try {
      // One feedback at a time: each write is its own transaction on a small pool.
      const outcome = await setFeedbackStatus(
        actor,
        id,
        batch.status,
        row.status,
      );
      results.push(
        outcome.kind === "ok"
          ? { id, title: row.title, ok: true }
          : {
              id,
              title: row.title,
              ok: false,
              error:
                "Someone else changed this feedback. Reload and try again.",
            },
      );
    } catch (cause) {
      failures.push(cause);
      results.push({
        id,
        title: row.title,
        ok: false,
        error: "Something went wrong on this feedback. Try it on its own.",
      });
    }
  }

  if (failures.length > 0) {
    reportSentryError(failures[0], {
      subsystem: "staff",
      op: "feedback-batch",
      extra: { failed: failures.length },
      fingerprint: ["staff-feedback-batch"],
    });
  }
  return results;
}
