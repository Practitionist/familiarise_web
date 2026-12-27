import { z } from "zod";

import { assertMoneyEffectMayRun } from "@/lib/backoffice/maintenance-gate";
import { withOpsAction } from "@/lib/backoffice/ops-action-log";
import { OpsRefusal } from "@/lib/backoffice/ops-refusal-error";
import {
  assertTypedConfirm,
  typedConfirmShape,
} from "@/lib/backoffice/typed-confirm-door";
import { TYPED_CONFIRM_WORDS } from "@/lib/ui/typed-confirm";
import {
  applyBestEffortEffects,
  applyTransactionalEffects,
  restoreStreamAccess,
  type ModerationReportRef,
  type TransactionalEffectResult,
} from "@/lib/moderation/side-effects";
import {
  BACKOFFICE_ROLES,
  changeOperatorRole,
  lockActingAdmin,
} from "@/lib/auth/operator-role";
import { stampSessionEnds } from "@/lib/auth/session-access-log";
import { flushNotificationsAfter } from "@/lib/novu/stage-then-attempt";
import { reportSentryError } from "@/lib/observability/report";

/**
 * PATCH /api/admin/team/members/{userId} — an admin suspends a colleague, lets them back, or moves them between staff
 * and admin. Each needs a fresh sign-in and a reason; none works on oneself, and an admin always remains.
 *
 * A suspension runs the moderation queue's own effects (`lib/moderation/side-effects.ts`): the ban flags, every session
 * ended, their bookings cancelled. It opens no report, because nobody was reported; the audit row is its trail.
 */
export const PATCH = withOpsAction(
  // Admin-only: the same grant that removes a role also removes access.
  "users.moderate",
  (body) => `team.member.${body.action}`,
  {
    action: z.enum(["suspend", "reactivate", "change-role"]),
    /** The role `change-role` gives. */
    role: z.enum(BACKOFFICE_ROLES).optional(),
    /**
     * Days until the suspension lapses. `USER_SUSPENDED` is a TIME box, not a
     * ban: `banExpires` past means BetterAuth's admin plugin auto-unbans at
     * sign-in (lib/auth.ts `admin({…})`), so a forgotten suspension heals
     * itself rather than becoming an accidental permanent one. Capped at 365
     * because "until someone remembers" is not a duration.
     */
    suspensionDays: z.number().int().min(1).max(365).optional(),
    ...typedConfirmShape,
  },
  {
    mode: "tx",
    run: async (tx, { body, actor, params }) => {
      const userId = params.userId;
      if (!userId) {
        throw new OpsRefusal("INVALID_BODY", "Missing operator id.", 400);
      }
      if (body.action === "suspend" && body.suspensionDays === undefined) {
        throw new OpsRefusal(
          "INVALID_BODY",
          "Give a suspension length in days — a suspension without one never lifts itself.",
          400,
        );
      }

      if (body.action === "change-role" && body.role === undefined) {
        throw new OpsRefusal("INVALID_BODY", "Choose staff or admin.", 400);
      }
      if (body.action !== "reactivate") await lockActingAdmin(tx, actor.userId);

      const target = await tx.user.findUnique({
        where: { id: userId },
        select: {
          id: true,
          role: true,
          email: true,
          banned: true,
          banExpires: true,
        },
      });
      if (!target) {
        throw new OpsRefusal(
          "NOT_FOUND",
          "That operator no longer exists.",
          404,
        );
      }
      // Scoped to the two privileged roles. This door is on the Team page, but
      // a `userId` is a `userId` — without this check it would be the most
      // convenient ban-a-customer route in the app, reached through an
      // operator-only URL.
      const role = BACKOFFICE_ROLES.find((known) => known === target.role);
      if (!role) {
        throw new OpsRefusal(
          "NOT_AN_OPERATOR",
          "That account is not a staff member or administrator.",
          400,
        );
      }

      if (userId === actor.userId) {
        throw body.action === "change-role"
          ? new OpsRefusal(
              "SELF_ROLE_CHANGE_FORBIDDEN",
              "You can’t change your own role. Another admin has to.",
              409,
            )
          : new OpsRefusal(
              "SELF_SUSPEND_FORBIDDEN",
              "You cannot suspend your own account — you would lock yourself out of the only page that can lift it.",
              409,
            );
      }

      if (body.action === "change-role" && body.role) {
        const { revoked, ended } = await changeOperatorRole(
          tx,
          { id: target.id, role },
          body.role,
        );
        return {
          afterCommit: () => stampSessionEnds(ended),
          target: { kind: "User", id: target.id },
          correlationId: `user:${target.id}`,
          before: { role },
          after: { role: body.role, sessionsRevoked: revoked },
          response: {
            userId: target.id,
            role: body.role,
            sessionsRevoked: revoked,
          },
        };
      }

      if (body.action === "suspend") {
        if (target.banned) {
          throw new OpsRefusal(
            "ALREADY_SUSPENDED",
            "That account is already suspended.",
            409,
          );
        }
        // The ref `applyTransactionalEffects` expects. It is a moderation
        // report reference, and there is no report here — but the ban branch
        // reads exactly one field of it, `targetUserId`, and passes. Building
        // a fake report row to satisfy a type would be worse than saying so.
        const report: ModerationReportRef = {
          id: target.id,
          // Never read on the USER_SUSPENDED path. `OTHER` because this is
          // not about reported content.
          type: "OTHER",
          targetUserId: target.id,
          reviewId: null,
        };
        const transactional: TransactionalEffectResult =
          await applyTransactionalEffects(tx, {
            actionType: "USER_SUSPENDED",
            report,
            staffUserId: actor.userId,
            notes: body.reason,
            suspensionDays: body.suspensionDays,
          });
        return {
          // Post-commit, like every other call site of these two phases
          // (lib/moderation/side-effects.ts's own docblock): the bulk-cancel
          // leg opens its own transaction and cannot join this one, and a
          // rolled-back suspension must not cancel anyone's bookings.
          afterCommit: () =>
            runBestEffort(
              {
                actionType: "USER_SUSPENDED",
                report,
                staffUserId: actor.userId,
                notes: body.reason,
              },
              transactional,
            ),
          target: { kind: "User", id: target.id },
          correlationId: `user:${target.id}`,
          before: { banned: target.banned, banExpires: null },
          after: {
            banned: true,
            banExpires: transactional.banExpires,
            sessionsRevoked: transactional.sessionsRevoked ?? 0,
          },
          response: {
            userId: target.id,
            status: "SUSPENDED",
            banExpires: transactional.banExpires,
            sessionsRevoked: transactional.sessionsRevoked ?? 0,
          },
        };
      }

      // reactivate. Idempotent on the database (a hand-edited row is exactly
      // the case this repairs) and unconditional on Stream — a deactivated
      // Stream user cannot connect, and nothing else in the codebase undoes
      // it. Same shape as the moderation queue's unban route.
      const lifted = await tx.user.updateMany({
        where: { id: target.id, banned: true },
        data: { banned: false, banReason: null, banExpires: null },
      });
      return {
        afterCommit: () =>
          restoreStreamAccess(target.id).catch((error: unknown) => {
            reportSentryError(error, {
              subsystem: "moderation",
              op: "team.reactivate:stream",
              expected: true,
            });
          }),
        target: { kind: "User", id: target.id },
        correlationId: `user:${target.id}`,
        before: { banned: target.banned, banExpires: target.banExpires },
        after: { banned: false, banExpires: null, liftedColumns: lifted.count },
        response: {
          userId: target.id,
          status: "ACTIVE",
          liftedColumns: lifted.count,
        },
      };
    },
  },
  {
    stepUp: true,
    // A suspension cancels the operator's own bookings after commit, which can refund them, so it needs CANCEL.
    precheck: async ({ body }) => {
      if (body.action !== "suspend") return;
      await assertMoneyEffectMayRun("team-member-suspend");
      assertTypedConfirm(body.confirm, TYPED_CONFIRM_WORDS.cancel, true);
    },
  },
);

/** The phase-2 half, off the transaction, best-effort by construction. */
async function runBestEffort(
  input: Parameters<typeof applyBestEffortEffects>[0],
  transactional: TransactionalEffectResult,
): Promise<void> {
  try {
    const summary = await applyBestEffortEffects(input, transactional);
    await flushNotificationsAfter(
      {
        bells: summary.stagedBells,
        emails: summary.stagedEmails,
      },
      "admin.moderation",
    );
    if (summary.errors?.length) {
      reportSentryError(new Error(summary.errors.join("; ")), {
        subsystem: "moderation",
        op: "team.suspend:side-effects",
        expected: true,
      });
    }
  } catch (error) {
    reportSentryError(error, {
      subsystem: "moderation",
      op: "team.suspend:side-effects",
      expected: true,
    });
  }
}
