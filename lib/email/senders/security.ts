/**
 * Account security notices: second-factor and passkey changes, backup-code
 * use, two-factor lockouts and recovery. Required notices, sent from security@.
 */

import * as React from "react";
import {
  EmailReplacedEmail,
  emailReplacedSubject,
  type EmailReplacedKind,
} from "@/emails/auth/EmailReplacedEmail";
import SecurityEventEmail, {
  securityEventSubject,
  type SecurityEvent,
} from "@/emails/auth/SecurityEventEmail";
import { getAppUrl } from "@/lib/url";
import { EMAIL_BUDGET_MS, SENDERS, supportEmail } from "../config";
import { mailZone } from "../preferences";
import { renderEmail } from "../render";
import type { PreparedRecipientEmails } from "../send-to-recipients";
import {
  defineFixedBudgetEmailSender,
  defineLifecyclePreparer,
  defineLifecycleStager,
  greet,
  whenText,
  type RecipientEmailSpec,
} from "./shared";

export type { SecurityEvent };

export interface SecurityEventEmailArgs {
  userId: string;
  event: SecurityEvent;
  occurredAt: Date;
}

/** One notice about `subjectUserId`'s account, rendered for each recipient. */
function securityEventSpec(
  subjectUserId: string,
  event: SecurityEvent,
  occurredAt: Date,
): RecipientEmailSpec {
  return {
    emailType: "SECURITY_EVENT",
    category: null,
    from: SENDERS.security,
    traceRenderFailure: true,
    entityRef: `user:${subjectUserId}`,
    subject: () => securityEventSubject(event),
    render: (r) =>
      React.createElement(SecurityEventEmail, {
        recipientName: greet(r),
        event,
        occurredAtText: whenText(occurredAt, r.zone),
        untilText: untilText(event, r.zone),
        supportEmail: supportEmail(),
      }),
  };
}

function untilText(event: SecurityEvent, zone: string): string | undefined {
  if (event.kind === "two-factor-locked") {
    return whenText(event.lockedUntil, zone);
  }
  if (event.kind === "two-factor-recovery-unavailable") {
    return whenText(event.availableAt, zone);
  }
  return undefined;
}

const buildSecurityEventSpec = ({
  userId,
  event,
  occurredAt,
}: SecurityEventEmailArgs) => ({
  userIds: [userId],
  spec: securityEventSpec(userId, event, occurredAt),
});

export const sendSecurityNoticeEmail =
  defineFixedBudgetEmailSender<SecurityEventEmailArgs>(
    EMAIL_BUDGET_MS.AUTH,
    buildSecurityEventSpec,
  );

/** Renders the notice before the transaction that stages it. */
export const prepareSecurityNoticeEmail =
  defineLifecyclePreparer<SecurityEventEmailArgs>(buildSecurityEventSpec);

/** Stages the notice in the transaction of the change it reports. */
export const stageSecurityNoticeEmail =
  defineLifecycleStager<SecurityEventEmailArgs>(buildSecurityEventSpec);

export interface AdminsSecurityNoticeArgs {
  /** The account the notice is about. */
  subjectUserId: string;
  adminIds: string[];
  event: SecurityEvent;
  occurredAt: Date;
}

/** Stages one notice to several administrators about another account, in the transaction of its change. */
export const stageAdminsSecurityNoticeEmail =
  defineLifecycleStager<AdminsSecurityNoticeArgs>(
    ({ subjectUserId, adminIds, event, occurredAt }) => ({
      userIds: adminIds,
      spec: securityEventSpec(subjectUserId, event, occurredAt),
    }),
  );

/**
 * The notice to the address an account stops using, rendered before the transaction that stages it;
 * a render failure throws, so no address changes without it. It has no delivery policy, because the
 * send-time check refuses mail to an address that is no longer the account's.
 */
export async function prepareEmailReplacedNotice(
  user: { id: string; email: string; name: string; timezone: string | null },
  { kind, occurredAt }: { kind: EmailReplacedKind; occurredAt: Date },
): Promise<PreparedRecipientEmails> {
  const rendered = await renderEmail(
    React.createElement(EmailReplacedEmail, {
      recipientName: user.name.trim() || "there",
      occurredAtText: whenText(occurredAt, mailZone(user.timezone)),
      supportEmail: supportEmail(),
      kind,
      undoUrl: `${getAppUrl()}/auth/email-change/undo`,
    }),
  );
  return {
    emailType: "EMAIL_REPLACED",
    entityRef: `user:${user.id}`,
    messages: [
      {
        from: SENDERS.security,
        to: user.email,
        subject: emailReplacedSubject(kind),
        ...rendered,
      },
    ],
    skipped: 0,
    failed: 0,
  };
}
