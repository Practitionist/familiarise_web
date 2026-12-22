import { securityBell, type SecurityEvent } from "@/lib/auth/security-email";
import { EMAIL_BUDGET_MS } from "@/lib/email/config";
import { stageSecurityNoticeEmail } from "@/lib/email/senders/security";
import type { StagedNotificationBundle } from "@/lib/novu/stage-then-attempt";
import type { Tx } from "@/lib/prisma";

/**
 * Stages the bell and the email for `event` in the transaction of the change it reports; pass the
 * bundle to `flushNotificationsAfter` once it commits. An email that fails to render leaves its trace row and never throws.
 */
export async function stageSecurityEvent(
  tx: Tx,
  userId: string,
  event: SecurityEvent,
): Promise<StagedNotificationBundle> {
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
