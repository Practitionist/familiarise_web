/**
 * Account security notices: second-factor and passkey changes, backup-code
 * use, two-factor lockouts and recovery. Required notices, sent from security@.
 */

import * as React from "react";
import SecurityEventEmail, {
  securityEventSubject,
  type SecurityEvent,
} from "@/emails/auth/SecurityEventEmail";
import { EMAIL_BUDGET_MS, SENDERS, supportEmail } from "../config";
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

export interface AdminsSecurityNoticeArgs {
  /** The account the notice is about. */
  subjectUserId: string;
  adminIds: string[];
  event: SecurityEvent;
  occurredAt: Date;
}

/** One notice to several administrators about another account, reported once. */
export const sendAdminsSecurityNoticeEmail =
  defineFixedBudgetEmailSender<AdminsSecurityNoticeArgs>(
    EMAIL_BUDGET_MS.AUTH,
    ({ subjectUserId, adminIds, event, occurredAt }) => ({
      userIds: adminIds,
      spec: securityEventSpec(subjectUserId, event, occurredAt),
    }),
  );

/** Renders the notice before the transaction that stages it. */
export const prepareSecurityNoticeEmail =
  defineLifecyclePreparer<SecurityEventEmailArgs>(buildSecurityEventSpec);

/** Stages the notice in the transaction of the change it reports. */
export const stageSecurityNoticeEmail =
  defineLifecycleStager<SecurityEventEmailArgs>(buildSecurityEventSpec);
