/**
 * Account security notices: second-factor and passkey changes, backup-code
 * use and two-factor lockouts. Required notices, sent from security@.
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

function buildSecurityEventSpec({
  userId,
  event,
  occurredAt,
}: SecurityEventEmailArgs): { userIds: string[]; spec: RecipientEmailSpec } {
  return {
    userIds: [userId],
    spec: {
      emailType: "SECURITY_EVENT",
      category: null,
      from: SENDERS.security,
      traceRenderFailure: true,
      entityRef: `user:${userId}`,
      subject: () => securityEventSubject(event),
      render: (r) =>
        React.createElement(SecurityEventEmail, {
          recipientName: greet(r),
          event,
          occurredAtText: whenText(occurredAt, r.zone),
          lockedUntilText:
            event.kind === "two-factor-locked"
              ? whenText(event.lockedUntil, r.zone)
              : undefined,
          supportEmail: supportEmail(),
        }),
    },
  };
}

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
