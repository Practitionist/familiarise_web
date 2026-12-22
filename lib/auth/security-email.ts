import type { SecurityEvent } from "@/lib/email";
import { notifyAccountSecurityNotice } from "@/lib/novu/service";
import type { Tx } from "@/lib/prisma";
import {
  flushNotificationsAfter,
  type StagedNotificationBundle,
} from "@/lib/novu/stage-then-attempt";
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
      return "TWO_FACTOR_DISABLED";
    case "backup-codes-regenerated":
    case "backup-code-used":
    case "two-factor-locked":
    case "payout-account-changed":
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
    default:
      return undefined;
  }
}

/** Rings the event's bell; the key's instant makes one event one bell. */
function securityBell(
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
 * Stages the bell and the email for `event` in the transaction of the change it reports; pass the
 * bundle to `flushNotificationsAfter` once it commits. An email that fails to render leaves its trace row and never throws.
 */
export async function stageSecurityEvent(
  tx: Tx,
  userId: string,
  event: SecurityEvent,
): Promise<StagedNotificationBundle> {
  // Loaded on send so the email stack stays out of every route's auth graph.
  const { EMAIL_BUDGET_MS, stageSecurityNoticeEmail } =
    await import("@/lib/email");
  const occurredAt = new Date();
  const bells = await securityBell(userId, event, occurredAt, { tx });
  return {
    bells: bells.map((result) => result.staged),
    emails: [
      {
        list: await stageSecurityNoticeEmail(tx, { userId, event, occurredAt }),
        emailType: "SECURITY_EVENT",
        budgetMs: EMAIL_BUDGET_MS.AUTH,
      },
    ],
  };
}

/**
 * Sends the account-security notice for `event` across both Novu bell and email.
 * Only for a change Better Auth commits itself; one of ours stages with {@link stageSecurityEvent}.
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
