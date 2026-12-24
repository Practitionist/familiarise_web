import type { Prisma } from "@prisma/client";

import { withOpsAction } from "@/lib/backoffice/ops-action-log";
import { isUniqueViolation } from "@/lib/db/pg-errors";
import { Refusal } from "@/lib/errors/refusal";
import type { Tx } from "@/lib/prisma";
import {
  BlogDecisionShape,
  BlogPublishShape,
  BlogSensitivityShape,
  MAX_CHANGE_ROUNDS,
} from "./contract";
import { transitionBlogSubmission } from "./transition";

/**
 * The staff doors of a blog submission: decide, flag as sensitive and mark published. Each is one
 * audited transaction whose conditional update carries the rule it enforces.
 */

const TARGET = "BlogSubmission";
const isAdmin = (role: string) => role === "ADMIN";

const adminOnly = (userMessage: string) =>
  new Refusal({ code: "ADMIN_ONLY", httpStatus: 403, userMessage });

/** Why a conditional update matched no row: the submission is gone, or it is in another state. */
async function conflictOf(tx: Tx, id: string): Promise<Refusal> {
  const row = await tx.blogSubmission.findUnique({
    where: { id },
    select: { status: true },
  });
  if (!row) {
    return new Refusal({
      code: "NOT_FOUND",
      httpStatus: 404,
      userMessage: "Submission not found",
    });
  }
  return new Refusal({
    code: "STATE_CHANGED",
    userMessage:
      "This submission changed while you were reviewing it. Reload to see its current version.",
    context: { status: row.status },
  });
}

/** SUBMITTED to CHANGES_REQUESTED, APPROVED or DECLINED, on the version the reviewer read. */
export const decideBlogSubmissionDoor = withOpsAction(
  "blog.review",
  "blogSubmission.decide",
  BlogDecisionShape,
  {
    mode: "tx",
    run: async (tx, { body, actor, params }) => {
      const id = params.submissionId ?? "";
      const { decision, round } = body;
      const feedback = body.feedback || null;
      if (decision !== "APPROVED" && !feedback) {
        throw new Refusal({
          code: "FEEDBACK_REQUIRED",
          httpStatus: 400,
          userMessage: "Tell the expert why: they read this message.",
        });
      }
      if (decision === "CHANGES_REQUESTED" && round > MAX_CHANGE_ROUNDS) {
        throw new Refusal({
          code: "ROUND_CAP",
          userMessage: `This expert has already answered ${MAX_CHANGE_ROUNDS} change requests; approve or decline.`,
        });
      }
      const where: Prisma.BlogSubmissionWhereInput = { round };
      if (decision === "APPROVED" && !isAdmin(actor.role)) {
        where.isSensitive = false;
      }
      const moved = await transitionBlogSubmission(tx, {
        id,
        from: "SUBMITTED",
        where,
        data: {
          status: decision,
          decidedAt: new Date(),
          decidedById: actor.userId,
          feedback,
          internalNote: body.internalNote || null,
        },
      });
      if (!moved) {
        const blocked =
          where.isSensitive === false &&
          (await tx.blogSubmission.count({
            where: { id, status: "SUBMITTED", round, isSensitive: true },
          })) > 0;
        throw blocked
          ? adminOnly(
              "Only an admin can approve an article with financial, tax, legal or health advice.",
            )
          : await conflictOf(tx, id);
      }
      return {
        target: { kind: TARGET, id },
        before: { status: "SUBMITTED", round },
        after: { status: decision, round },
        response: { status: decision },
        afterCommit: moved.attemptNotice,
      };
    },
  },
  // The feedback to the expert is the reason a refusal gives; an approval needs none.
  { reasonRequired: () => false },
);

/** Any reviewer may set the flag; only an admin may clear it. Neither moves a decided submission. */
export const flagBlogSubmissionDoor = withOpsAction(
  "blog.review",
  "blogSubmission.sensitivity",
  BlogSensitivityShape,
  {
    mode: "tx",
    run: async (tx, { body, actor, params }) => {
      const id = params.submissionId ?? "";
      const { isSensitive } = body;
      if (!isSensitive && !isAdmin(actor.role)) {
        throw adminOnly("Only an admin can clear this flag.");
      }
      const { count } = await tx.blogSubmission.updateMany({
        where: {
          id,
          status: { in: ["SUBMITTED", "CHANGES_REQUESTED"] },
          isSensitive: !isSensitive,
        },
        data: { isSensitive },
      });
      if (count === 0) throw await conflictOf(tx, id);
      return {
        target: { kind: TARGET, id },
        before: { isSensitive: !isSensitive },
        after: { isSensitive },
        response: { isSensitive },
      };
    },
  },
);

/** APPROVED to PUBLISHED, once the article is live at `publishedPath`. */
export const publishBlogSubmissionDoor = withOpsAction(
  "blog.review",
  "blogSubmission.publish",
  BlogPublishShape,
  {
    mode: "tx",
    run: async (tx, { body, params }) => {
      const id = params.submissionId ?? "";
      const { publishedPath } = body;
      const moved = await transitionBlogSubmission(tx, {
        id,
        from: "APPROVED",
        data: { status: "PUBLISHED", publishedPath, publishedAt: new Date() },
      }).catch((error: unknown) => {
        if (!isUniqueViolation(error)) throw error;
        throw new Refusal({
          code: "PATH_TAKEN",
          userMessage:
            "Another submission is already published at this address.",
        });
      });
      if (!moved) throw await conflictOf(tx, id);
      return {
        target: { kind: TARGET, id },
        before: { status: "APPROVED" },
        after: { status: "PUBLISHED", publishedPath },
        response: { status: "PUBLISHED", publishedPath },
        afterCommit: moved.attemptNotice,
      };
    },
  },
  { reasonRequired: () => false },
);
