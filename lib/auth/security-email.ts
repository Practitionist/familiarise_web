import type { SecurityEvent } from "@/lib/email";
import { notifyAccountSecurityNotice } from "@/lib/novu/service";
import type { Tx } from "@/lib/prisma";
import { flushNotificationsAfter } from "@/lib/novu/stage-then-attempt";
import { goHref } from "@/lib/dashboard/go";
import { getAppUrl } from "@/lib/url";
import { reportSentryError } from "@/lib/observability/report";

export type { SecurityEvent };

function securityBellKind(
  event: SecurityEvent,
):
  | "TWO_FACTOR_ENABLED"
  | "TWO_FACTOR_DISABLED"
  | "PASSKEY_ADDED"
  | "PASSKEY_REMOVED"
  | "SECURITY_UPDATE" {
  switch (event.kind) {
    case "passkey-added":
      return "PASSKEY_ADDED";
    case "passkey-removed":
      return "PASSKEY_REMOVED";
    case "authenticator-added":
      return "TWO_FACTOR_ENABLED";
    case "two-factor-reset-by-admin":
    case "two-factor-reset-by-email-link":
      return "TWO_FACTOR_DISABLED";
    case "backup-codes-regenerated":
    case "two-factor-recovery-unavailable":
    case "admin-two-factor-reset-by-email-link":
    case "backup-code-used":
    case "two-factor-locked":
    case "payout-account-changed":
    case "sso-identity-unlinked":
    case "email-changed":
    case "email-moved-by-support":
    case "email-change-undone":
      return "SECURITY_UPDATE";
  }
}

function securityBellMessage(event: SecurityEvent): string | undefined {
  switch (event.kind) {
    case "backup-codes-regenerated":
      return "Your two-factor backup codes were regenerated.";
    case "backup-code-used":
      return "A backup code was used to sign in to your account.";
    case "two-factor-locked":
      return "Two-factor authentication was temporarily locked after repeated failed attempts.";
    case "two-factor-recovery-unavailable":
      return "Email recovery of your two-factor sign-in was refused because your password changed recently.";
    case "sso-identity-unlinked":
      return "Your old company sign-in was removed and every device was signed out.";
    case "email-changed":
      return "The email of your account was changed and every device was signed out.";
    case "email-moved-by-support":
      return "Support moved your account to another email, and every device was signed out.";
    case "email-change-undone":
      return "The change of your account's email was undone and every device was signed out.";
    default:
      return undefined;
  }
}

/** Rings the event's bell; the key's instant makes one event one bell. */
export function securityBell(
  userId: string,
  event: SecurityEvent,
  occurredAt: Date,
  opts: { tx: Tx } | { deferAttempt: true },
) {
  const message = securityBellMessage(event);
  return notifyAccountSecurityNotice(
    userId,
    {
      kind: securityBellKind(event),
      ...(message ? { message } : {}),
      dashboardUrl: `${getAppUrl()}${goHref("auto", "settings/account")}`,
    },
    `security-event:${event.kind}:${userId}:${occurredAt.getTime()}`,
    opts,
  );
}

/**
 * Sends the account-security notice for `event` across both Novu bell and email.
 * Only for a change Better Auth commits itself; one of ours stages with `stageSecurityEvent`.
 * The sender re-reads address, name and zone from the user row; this never throws.
 */
export async function sendSecurityEventEmail(
  user: { id: string; email: string; name?: string | null },
  event: SecurityEvent,
): Promise<void> {
  try {
    const occurredAt = new Date();
    const [, bellResults] = await Promise.all([
      // Loaded on send so the email stack stays out of every route's auth graph.
      import("@/lib/email")
        .then(({ sendSecurityNoticeEmail }) =>
          sendSecurityNoticeEmail({ userId: user.id, event, occurredAt }),
        )
        .catch((err) => {
          console.error("[auth] Failed to send security notice email:", err);
          return undefined;
        }),
      securityBell(user.id, event, occurredAt, { deferAttempt: true }).catch(
        (err) => {
          console.error("[auth] Failed to stage security notice bell:", err);
          return [];
        },
      ),
    ]);
    if (bellResults.length > 0) {
      await flushNotificationsAfter(
        { bells: bellResults.flatMap((r) => (r.staged ? [r.staged] : [])) },
        `auth:security-event:${event.kind}`,
      ).catch(() => undefined);
    }
  } catch (error) {
    reportSentryError(error, {
      subsystem: "auth",
      op: "security-event-email",
      level: "warning",
      tags: { securityEvent: event.kind },
      extra: { userId: user.id },
    });
  }
}
