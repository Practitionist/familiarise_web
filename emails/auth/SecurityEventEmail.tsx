import * as React from "react";
import { Button, Section, Text } from "react-email";
import { EmailLayout } from "@/emails/components/EmailLayout";
import {
  button,
  buttonContainer,
  heading,
  paragraph,
} from "@/emails/components/styles";
import { ERASURE_UNDER_WAY } from "@/lib/auth/email-change-contract";

export type SecurityEvent =
  | { kind: "authenticator-added" }
  | { kind: "passkey-added"; passkeyName: string | null }
  | { kind: "passkey-removed" }
  | { kind: "backup-codes-regenerated" }
  | { kind: "backup-code-used"; remaining: number }
  | { kind: "two-factor-reset-by-admin" }
  | { kind: "two-factor-reset-by-email-link"; ip: string | null }
  | { kind: "two-factor-recovery-unavailable"; availableAt: Date }
  | {
      kind: "admin-two-factor-reset-by-email-link";
      adminEmail: string;
      ip: string | null;
    }
  | { kind: "two-factor-locked"; lockedUntil: Date }
  | { kind: "payout-account-changed"; freezeUrl: string }
  | { kind: "sso-identity-unlinked" }
  | { kind: "email-changed" }
  | { kind: "email-moved-by-support" }
  | {
      kind: "email-change-undone";
      /** What became of a request to erase the account that was opened since the change. */
      erasure: "none" | "stopped" | "under-way";
    };

export interface SecurityEventEmailProps {
  recipientName: string;
  event: SecurityEvent;
  /** Pre-formatted in the recipient's zone. */
  occurredAtText: string;
  /** Pre-formatted in the recipient's zone: the lock's end, or when email recovery opens. */
  untilText?: string;
  supportEmail: string;
}

export const LOW_BACKUP_CODES = 3;

export function securityEventSubject(event: SecurityEvent): string {
  switch (event.kind) {
    case "authenticator-added":
      return "An authenticator app was added to your Familiarise account";
    case "passkey-added":
      return "A passkey was added to your Familiarise account";
    case "passkey-removed":
      return "A passkey was removed from your Familiarise account";
    case "backup-codes-regenerated":
      return "Your Familiarise backup codes were regenerated";
    case "backup-code-used":
      return "A backup code was used on your Familiarise account";
    case "two-factor-reset-by-admin":
    case "two-factor-reset-by-email-link":
      return "Your Familiarise two-factor authentication was reset";
    case "two-factor-recovery-unavailable":
      return "Email recovery of your Familiarise two-factor sign-in is not available yet";
    case "admin-two-factor-reset-by-email-link":
      return "An administrator's two-factor sign-in was reset by email link";
    case "two-factor-locked":
      return "Two-factor sign-in is locked on your Familiarise account";
    case "payout-account-changed":
      return "Your payout account details were added or changed";
    case "sso-identity-unlinked":
      return "Your company sign-in was removed from your Familiarise account";
    case "email-changed":
      return "This is now the email of your Familiarise account";
    case "email-moved-by-support":
      return "Your Familiarise account moved to this address";
    case "email-change-undone":
      return "The change of your Familiarise email was undone";
  }
}

function codesLeft(count: number): string {
  return count === 1 ? "1 backup code" : `${count} backup codes`;
}

const fromIp = (ip: string | null) => (ip ? ` from ${ip}` : "");

function eventLines(
  event: SecurityEvent,
  when: string,
  untilText: string | undefined,
): string[] {
  switch (event.kind) {
    case "authenticator-added":
      return [
        `An authenticator app was set up for two-factor sign-in on your account on ${when}.`,
      ];
    case "passkey-added":
      return [
        event.passkeyName
          ? `A new passkey, "${event.passkeyName}", was added to your account on ${when}. It can now be used to sign in.`
          : `A new passkey was added to your account on ${when}. It can now be used to sign in.`,
      ];
    case "passkey-removed":
      return [
        `A passkey was removed from your account on ${when}. It can no longer be used to sign in.`,
      ];
    case "backup-codes-regenerated":
      return [
        `New two-factor backup codes were generated for your account on ${when}. Your previous backup codes no longer work.`,
      ];
    case "backup-code-used": {
      const lines = [
        `One of your two-factor backup codes was used on ${when}. You have ${codesLeft(event.remaining)} left.`,
      ];
      if (event.remaining <= LOW_BACKUP_CODES) {
        lines.push(
          "Generate a new set of backup codes from your security settings now so you are not locked out.",
        );
      }
      return lines;
    }
    case "two-factor-reset-by-admin":
      return [
        `An administrator reset two-factor authentication on your account on ${when}.`,
        "Use the setup link in the separate email we sent you to set a new password, then set up two-factor authentication again.",
      ];
    case "two-factor-reset-by-email-link":
      return [
        `Your authenticator, backup codes and passkeys were removed using an emailed recovery link${fromIp(event.ip)} on ${when}, and every session was signed out.`,
        "Sign in with your password to set up a new authenticator. If this was not you, someone knows both your password and your email: tell the team now.",
      ];
    case "two-factor-recovery-unavailable":
      return [
        `A recovery link for your two-factor sign-in was asked for on ${when}. It is not available until ${untilText ?? "48 hours after your last password change"}, because your password changed recently.`,
        "If you did not change your password, someone else knows your email: tell the team now.",
      ];
    case "admin-two-factor-reset-by-email-link":
      return [
        `The two-factor sign-in of ${event.adminEmail} was reset with an emailed recovery link${fromIp(event.ip)} on ${when}. They must set up a new authenticator at their next sign-in.`,
      ];
    case "two-factor-locked":
      return [
        `Too many incorrect two-factor codes were entered for your account, most recently on ${when}.`,
        `Two-factor sign-in is locked until ${untilText ?? "the lock expires"}. Someone who tried may already know your password, so change it once you are back in.`,
      ];
    case "payout-account-changed":
      return [
        `Your payout account details were added or changed on ${when}. If this wasn't you, freeze payouts.`,
      ];
    case "sso-identity-unlinked":
      return [
        `Our support team removed your old company sign-in from your account on ${when}, because your organisation asked for it. Every device was signed out.`,
        "Sign in with your company again to connect the new one.",
      ];
    case "email-changed":
      return [
        `Your account's email was changed to this address on ${when}, and every device was signed out. Sign in with this address from now on.`,
      ];
    case "email-moved-by-support":
      return [
        `Our support team moved your account to this address on ${when}, as you asked on the call. Every device was signed out, and the password and connected sign-ins were removed.`,
        'Choose a new password with "Forgot password?" on the sign-in page.',
      ];
    case "email-change-undone":
      return [
        `This address became your account's email again on ${when}. Every device was signed out, and the password and connected sign-ins were removed.`,
        'Choose a new password with "Forgot password?" on the sign-in page.',
        ...(event.erasure === "stopped"
          ? [
              "Since the change, somebody asked us to erase your account. We stopped that request, so your account stays.",
            ]
          : []),
        ...(event.erasure === "under-way" ? [ERASURE_UNDER_WAY] : []),
      ];
  }
}

function NotYouLine({
  event,
  supportEmail,
}: {
  event: SecurityEvent;
  supportEmail: string;
}) {
  if (event.kind === "admin-two-factor-reset-by-email-link") {
    return (
      <Text style={paragraph}>
        <strong>If {event.adminEmail} did not ask for this</strong>, contact
        support at {supportEmail} immediately.
      </Text>
    );
  }
  return (
    <Text style={paragraph}>
      <strong>If this wasn&apos;t you</strong>, contact support at{" "}
      {supportEmail} or your administrator immediately.
    </Text>
  );
}

// A required notice: no unsubscribe or preferences links.
export default function SecurityEventEmail({
  recipientName,
  event,
  occurredAtText,
  untilText,
  supportEmail,
}: SecurityEventEmailProps) {
  const subject = securityEventSubject(event);
  return (
    <EmailLayout preview={subject} requiredNotice>
      <Text style={heading}>{subject}</Text>
      <Text style={paragraph}>Hi {recipientName},</Text>
      {eventLines(event, occurredAtText, untilText).map((line) => (
        <Text key={line} style={paragraph}>
          {line}
        </Text>
      ))}
      {event.kind === "payout-account-changed" && (
        <Section style={buttonContainer}>
          <Button style={button} href={event.freezeUrl}>
            Freeze payouts
          </Button>
        </Section>
      )}
      <NotYouLine event={event} supportEmail={supportEmail} />
      <Section style={buttonContainer}>
        <Button style={button} href={`mailto:${supportEmail}`}>
          Contact support
        </Button>
      </Section>
    </EmailLayout>
  );
}
