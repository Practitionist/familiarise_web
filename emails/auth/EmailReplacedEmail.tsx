import * as React from "react";
import { Button, Section, Text } from "react-email";
import { EmailLayout } from "@/emails/components/EmailLayout";
import {
  button,
  buttonContainer,
  heading,
  paragraph,
} from "@/emails/components/styles";

export interface EmailReplacedEmailProps {
  recipientName: string;
  /** Pre-formatted in the account's zone. */
  occurredAtText: string;
  /** The page that undoes the change; absent when the change was itself an undo. */
  undoUrl?: string;
  supportEmail: string;
}

export const emailReplacedSubject = (undone: boolean) =>
  undone
    ? "Your Familiarise email was changed back"
    : "Your Familiarise email was changed";

/** Tells an address that an account stopped using it. It never names the address that replaced it. */
export function EmailReplacedEmail({
  recipientName,
  occurredAtText,
  undoUrl,
  supportEmail,
}: EmailReplacedEmailProps) {
  const subject = emailReplacedSubject(!undoUrl);
  return (
    <EmailLayout preview={subject} requiredNotice>
      <Text style={heading}>{subject}</Text>
      <Text style={paragraph}>Hi {recipientName},</Text>
      <Text style={paragraph}>
        {undoUrl
          ? `Your Familiarise account moved from this address to another one on ${occurredAtText}. If that was you, there is nothing else to do.`
          : `Your Familiarise account went back to its earlier address on ${occurredAtText}, and every device was signed out. This address no longer signs in to it.`}
      </Text>
      {undoUrl ? (
        <>
          <Text style={paragraph}>
            <strong>If this wasn&apos;t you</strong>, undo it within 7 days. We
            will send a link to this address to make sure it is you.
          </Text>
          <Section style={buttonContainer}>
            <Button style={button} href={undoUrl}>
              Undo the change
            </Button>
          </Section>
        </>
      ) : null}
      <Text style={paragraph}>
        Need help? Contact support at {supportEmail}.
      </Text>
    </EmailLayout>
  );
}
