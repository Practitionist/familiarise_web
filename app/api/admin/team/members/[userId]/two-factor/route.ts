import { randomBytes } from "node:crypto";
import { withOpsAction } from "@/lib/backoffice/ops-action-log";
import { OpsRefusal } from "@/lib/backoffice/ops-refusal-error";
import { revokeAllUserSessions } from "@/lib/auth/session-revoke";
import { stampSessionEnds } from "@/lib/auth/session-access-log";
import { isBackofficeRole } from "@/lib/auth/operator-session-policy";
import { singleUseTokensOf } from "@/lib/auth/account-lifecycle";
import { sendOperatorSetupLink } from "@/lib/auth/operators";
import { stageSecurityEvent } from "@/lib/auth/stage-security-event";
import { flushNotificationsAfter } from "@/lib/novu/stage-then-attempt";

/**
 * DELETE /api/admin/team/members/{userId}/two-factor — reset an operator's
 * 2FA after a lost authenticator and spent backup codes.
 *
 * ADMIN-only (`users.moderate`), never on oneself. In one transaction it
 * deletes the TwoFactor row, passkeys, pending verification tokens and emailed codes, clears
 * `twoFactorEnabled`, replaces the password with an unusable value and ends
 * every session and stages the operator's security notice; after commit the operator is
 * emailed a set-password link. Re-enrolment therefore needs the mailbox, not
 * the old password, which may be what was compromised.
 */
export const DELETE = withOpsAction(
  "users.moderate",
  "team.member.reset-2fa",
  {},
  {
    mode: "tx",
    run: async (tx, { params, actor }) => {
      const userId = params.userId;
      if (!userId) {
        throw new OpsRefusal("INVALID_BODY", "Missing operator id.", 400);
      }
      if (userId === actor.userId) {
        throw new OpsRefusal(
          "SELF_RESET_FORBIDDEN",
          "You cannot reset your own two-factor here. Ask another administrator to reset it, or sign out, sign in again and choose 'Can't use your authenticator or backup codes?'. No recovery link is sent for 48 hours after a password change.",
          403,
        );
      }
      const target = await tx.user.findUnique({
        where: { id: userId },
        select: {
          id: true,
          email: true,
          name: true,
          role: true,
          twoFactorEnabled: true,
        },
      });
      if (!target) {
        throw new OpsRefusal(
          "NOT_FOUND",
          "That operator no longer exists.",
          404,
        );
      }
      // A userId is a userId: without this the Team page would be a way to
      // strip a customer's second factor.
      if (!isBackofficeRole(target.role)) {
        throw new OpsRefusal(
          "NOT_AN_OPERATOR",
          "That account is not a staff member or administrator.",
          400,
        );
      }

      // First, so the User row's lock makes a recovery link or passkey being saved meanwhile wait.
      await tx.user.update({
        where: { id: userId },
        data: { twoFactorEnabled: false },
      });
      const removed = await tx.twoFactor.deleteMany({ where: { userId } });
      const passkeys = await tx.passkey.deleteMany({ where: { userId } });
      const tokens = await tx.verification.deleteMany({
        where: singleUseTokensOf(target),
      });
      // Not a bcrypt hash, so bcrypt.compare rejects every password without
      // spending hashing time inside the transaction.
      const password = `!disabled:${randomBytes(32).toString("base64url")}`;
      await tx.account.updateMany({
        where: { userId, providerId: "credential" },
        data: { password },
      });
      const { revoked, ended } = await revokeAllUserSessions(tx, userId);
      const notice = await stageSecurityEvent(tx, userId, {
        kind: "two-factor-reset-by-admin",
      });

      return {
        target: { kind: "User", id: userId },
        correlationId: `user:${userId}`,
        before: { twoFactorEnabled: target.twoFactorEnabled === true },
        after: {
          twoFactorEnabled: false,
          secretsRemoved: removed.count,
          passkeysRemoved: passkeys.count,
          tokensRemoved: tokens.count,
          sessionsRevoked: revoked,
          passwordRotated: true,
        },
        response: { userId, sessionsRevoked: revoked },
        // Independent sends: a failed setup link must not suppress the security notice.
        afterCommit: async () => {
          await stampSessionEnds(ended);
          const results = await Promise.allSettled([
            sendOperatorSetupLink(target.email),
            flushNotificationsAfter(notice, "two-factor-reset"),
          ]);
          const failures = results.flatMap((r) =>
            r.status === "rejected" ? [r.reason] : [],
          );
          if (failures.length > 0) {
            throw new AggregateError(
              failures,
              "two-factor reset emails failed",
            );
          }
        },
      };
    },
  },
  { stepUp: true },
);
