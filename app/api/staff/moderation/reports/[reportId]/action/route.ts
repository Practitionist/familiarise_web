/**
 * Staff Moderation Report Action API: resolve a report with its side effects.
 * A gateway door: the Stream and session steps run after the transaction, so
 * the audit row is written once the action has run, SUCCEEDED or FAILED.
 */

import prisma from "@/lib/prisma";
import {
  ModerationActionType,
  ModerationReportType,
  Prisma,
} from "@prisma/client";
import { z } from "zod";

import { withSerializableRetry } from "@/lib/db/serializable-retry";
import { hasBackofficePermission } from "@/lib/auth/backoffice-permissions";
import { lockActingAdmin } from "@/lib/auth/operator-role";
import { assertMoneyEffectMayRun } from "@/lib/backoffice/maintenance-gate";
import { withOpsAction } from "@/lib/backoffice/ops-action-log";
import { OpsRefusal } from "@/lib/backoffice/ops-refusal-error";
import {
  assertTypedConfirm,
  typedConfirmShape,
} from "@/lib/backoffice/typed-confirm-door";
import { TYPED_CONFIRM_WORDS } from "@/lib/ui/typed-confirm";
import { ERASED_REPORT_TEXT } from "@/lib/support/erasure";
import { UserRoleEnum } from "@/schemas/user";
import {
  applyTransactionalEffects,
  applyBestEffortEffects,
  prepareModerationNotices,
  type ModerationNoticeDrafts,
  persistActionSideEffects,
  type ModerationReportRef,
  type SideEffectSummary,
} from "@/lib/moderation/side-effects";
import * as Sentry from "@sentry/nextjs";
import {
  purgeExpertSurfaces,
  purgeReviewSurfaces,
} from "@/lib/data/public-cache";
import { flushNotificationsAfter } from "@/lib/novu/stage-then-attempt";

const VALID_ACTIONS: ModerationActionType[] = [
  "WARNING_ISSUED",
  "CONTENT_REMOVED",
  "USER_SUSPENDED",
  "USER_BANNED",
  "PROFILE_UNVERIFIED",
  "REVIEW_EXCLUDED_FROM_AGGREGATE",
  "FEEDBACK_EXCLUDED_FROM_AGGREGATE",
  "NO_ACTION",
];

type ModerationActionInput = {
  actionType: ModerationActionType;
  report: ModerationReportRef;
  staffUserId: string;
  notes?: string;
  suspensionDays?: number;
};

// `notes` persists on the action row, the door's `reason` when absent; capped so
// one pasted log dump cannot bloat it.
const moderationActionShape = {
  actionType: z.enum(
    VALID_ACTIONS as [ModerationActionType, ...ModerationActionType[]],
  ),
  notes: z.string().max(5000).optional(),
  suspensionDays: z.number().int().min(1).max(365).optional(),
  feedbackId: z.string().min(1).max(64).optional(),
  ...typedConfirmShape,
};

async function validateActionTargetBinding(
  report: {
    type: ModerationReportType;
    targetUserId: string;
    reviewId: string | null;
    review: { appointmentId: string | null } | null;
  },
  actionType: ModerationActionType,
  feedbackId: string | undefined,
): Promise<void> {
  const unbound = (message: string) =>
    new OpsRefusal("TARGET_NOT_BOUND", message);
  if (
    actionType === "CONTENT_REMOVED" &&
    report.type === "REVIEW" &&
    !report.reviewId
  ) {
    throw unbound("This review report names no review to remove");
  }
  if (actionType === "REVIEW_EXCLUDED_FROM_AGGREGATE" && !report.reviewId) {
    throw unbound("This report names no review to exclude from aggregate");
  }
  if (actionType !== "FEEDBACK_EXCLUDED_FROM_AGGREGATE") return;
  if (report.type !== "REVIEW" || !report.review?.appointmentId) {
    throw unbound(
      "Feedback exclusion requires a review report bound to an appointment",
    );
  }
  if (!feedbackId) {
    throw unbound(
      "A feedbackId is required to exclude feedback from aggregate",
    );
  }
  const feedback = await prisma.appointmentFeedback.findUnique({
    where: { id: feedbackId },
    select: { id: true, userId: true, appointmentId: true },
  });
  if (!feedback) throw new OpsRefusal("NOT_FOUND", "Feedback not found", 404);
  if (
    feedback.userId !== report.targetUserId ||
    feedback.appointmentId !== report.review.appointmentId
  ) {
    throw unbound(
      "Feedback does not belong to the reported review's session and author",
    );
  }
}

const ACCOUNT_DESTRUCTIVE = new Set<ModerationActionType>([
  "USER_BANNED",
  "USER_SUSPENDED",
]);

// Account-state side-effects commit atomically with the action row — the report
// can never read ACTION_TAKEN while the target kept access.
function applyModerationTransaction(
  reportId: string,
  actionType: ModerationActionType,
  notes: string | undefined,
  staffUserId: string,
  input: ModerationActionInput,
  drafts: ModerationNoticeDrafts,
) {
  return withSerializableRetry(() =>
    prisma.$transaction(
      async (tx) => {
        // The Team page's rule: never oneself, and an admin always remains. First, so a retry reads who is an admin afresh.
        if (ACCOUNT_DESTRUCTIVE.has(actionType)) {
          if (input.report.targetUserId === staffUserId) {
            throw new OpsRefusal(
              "SELF_BAN_FORBIDDEN",
              "You can’t ban or suspend your own account. Another admin has to decide this report.",
            );
          }
          await lockActingAdmin(tx, staffUserId);
        }
        // The audit row's before-state is what this transaction resolves from.
        const before = await tx.moderationReport.findUnique({
          where: { id: reportId },
          select: { status: true },
        });
        const moved = await tx.moderationReport.updateMany({
          where: {
            id: reportId,
            status: { in: ["PENDING", "UNDER_REVIEW", "ESCALATED"] },
          },
          data: {
            status: actionType === "NO_ACTION" ? "DISMISSED" : "ACTION_TAKEN",
            resolvedAt: new Date(),
            resolvedBy: staffUserId,
          },
        });
        if (moved.count === 0) {
          throw new OpsRefusal(
            "REPORT_RESOLVED",
            "This report has already been resolved",
          );
        }
        // An erased reporter's words were kept only for this decision.
        await tx.moderationReport.updateMany({
          where: { id: reportId, reportedBy: { erasedAt: { not: null } } },
          data: ERASED_REPORT_TEXT,
        });

        const action = await tx.moderationAction.create({
          data: {
            reportId,
            actionType,
            notes,
            takenById: staffUserId,
            reviewId:
              input.report.type === "REVIEW" ? input.report.reviewId : null,
            feedbackId: input.report.feedbackId ?? null,
          },
          include: {
            takenBy: {
              select: { id: true, name: true, email: true },
            },
          },
        });

        const transactional = await applyTransactionalEffects(
          tx,
          { ...input, actionId: action.id },
          drafts,
        );

        const updatedReport = await tx.moderationReport.findUniqueOrThrow({
          where: { id: reportId },
        });

        return {
          action,
          updatedReport,
          transactional,
          previousStatus: before?.status ?? null,
        };
      },
      {
        isolationLevel: Prisma.TransactionIsolationLevel.Serializable,
        maxWait: 10000,
        timeout: 30000,
      },
    ),
  );
}

function mayModerateUsers(actorRole: string): boolean {
  const role = UserRoleEnum.safeParse(actorRole);
  return role.success && hasBackofficePermission(role.data, "users.moderate");
}

/** POST /api/staff/moderation/reports/[reportId]/action — resolve the report. */
export const POST = withOpsAction(
  "moderation.manage",
  (body) => `moderation.action.${body.actionType}`,
  moderationActionShape,
  {
    mode: "gateway",
    target: ({ params }) => ({
      kind: "ModerationReport",
      id: params.reportId ?? "",
    }),
    run: async ({ body, actor, params }) => {
      const reportId = params.reportId ?? "";
      const { actionType, suspensionDays, feedbackId } = body;
      const notes = body.notes ?? body.reason;

      const canModerateUsers = mayModerateUsers(actor.role);
      if (ACCOUNT_DESTRUCTIVE.has(actionType) && !canModerateUsers) {
        throw new OpsRefusal(
          "FORBIDDEN",
          "Forbidden — banning or suspending an account requires an admin",
          403,
        );
      }

      const report = await prisma.moderationReport.findUnique({
        relationLoadStrategy: "join",
        where: { id: reportId },
        select: {
          id: true,
          type: true,
          reason: true,
          status: true,
          reportedById: true,
          targetUserId: true,
          reviewId: true,
          streamMessageId: true,
          review: {
            select: {
              appointmentId: true,
              expertProfile: { select: { user: { select: { name: true } } } },
            },
          },
        },
      });
      if (!report) throw new OpsRefusal("NOT_FOUND", "Report not found", 404);
      if (report.status === "ACTION_TAKEN" || report.status === "DISMISSED") {
        throw new OpsRefusal(
          "REPORT_RESOLVED",
          "This report has already been resolved",
        );
      }
      if (
        actionType === "CONTENT_REMOVED" &&
        report.type === "REVIEW" &&
        !canModerateUsers
      ) {
        throw new OpsRefusal(
          "FORBIDDEN",
          "Removing public reviews requires administrator permission",
          403,
        );
      }
      await validateActionTargetBinding(report, actionType, feedbackId);

      const input = {
        actionType,
        report: {
          id: report.id,
          type: report.type,
          reason: report.reason,
          reportedById: report.reportedById,
          targetUserId: report.targetUserId,
          reviewId: report.reviewId,
          reviewOf: report.review?.expertProfile.user.name ?? null,
          feedbackId,
          streamMessageId: report.streamMessageId,
        },
        staffUserId: actor.userId,
        notes,
        suspensionDays,
      };

      // Rendered before the decision's transaction, which only stages them.
      const drafts = await prepareModerationNotices(input);
      const { action, updatedReport, transactional, previousStatus } =
        await applyModerationTransaction(
          reportId,
          actionType,
          notes,
          actor.userId,
          input,
          drafts,
        );

      if (transactional.reviewRemovedExpertProfileId) {
        purgeReviewSurfaces(transactional.reviewRemovedExpertProfileId);
      }
      // A rejected expert's cached profile must stop offering trials and requests.
      if (transactional.unverifiedExpertProfileId) {
        purgeExpertSurfaces(transactional.unverifiedExpertProfileId);
      }

      let sideEffects: SideEffectSummary = transactional;
      try {
        sideEffects = await applyBestEffortEffects(
          { ...input, actionId: action.id },
          transactional,
        );
      } catch (error) {
        Sentry.captureException(
          error instanceof Error ? error : new Error(String(error)),
          { tags: { subsystem: "moderation" } },
        );
      }
      // Session ends carry IPs and phase 2 has stamped them; never persist
      // them, nor the seat holders phase 2 mails.
      const {
        stagedBells,
        stagedEmails,
        stagedSessionEnds,
        owedCohostEmails,
        ...persistedSideEffects
      } = sideEffects;
      await persistActionSideEffects(action.id, persistedSideEffects);
      await flushNotificationsAfter(
        { bells: stagedBells, emails: stagedEmails },
        "moderation.action",
      );

      return {
        target: { kind: "ModerationReport", id: reportId },
        // `status` is the gateway door's own SUCCEEDED or FAILED.
        before: { reportStatus: previousStatus ?? report.status },
        after: {
          reportStatus: updatedReport.status,
          actionType,
          actionId: action.id,
        },
        response: {
          action,
          report: updatedReport,
          sideEffects: persistedSideEffects,
          message: `Action '${actionType}' taken successfully`,
        },
      };
    },
  },
  {
    // The Team page's rule for the same act. A caller who may not ban is told so, not asked to sign in.
    stepUp: ({ body, actor }) =>
      ACCOUNT_DESTRUCTIVE.has(body.actionType) && mayModerateUsers(actor.role),
    // A ban or suspension cancels the account's bookings after commit, which can refund them, and
    // unverifying an expert ends their unpaid sales: both need CANCEL. It is asked whatever is booked
    // now, since a booking can arrive before the commit. A caller who may not ban is refused inside the door.
    precheck: async ({ body, actor }) => {
      const destructive = ACCOUNT_DESTRUCTIVE.has(body.actionType);
      if (destructive && !mayModerateUsers(actor.role)) return;
      if (destructive)
        await assertMoneyEffectMayRun("moderation-account-action");
      assertTypedConfirm(
        body.confirm,
        TYPED_CONFIRM_WORDS.cancel,
        destructive || body.actionType === "PROFILE_UNVERIFIED",
      );
    },
  },
);
