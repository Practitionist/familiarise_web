import * as React from "react";
import { Button, Section, Text } from "react-email";
import { EmailLayout } from "@/emails/components/EmailLayout";
import {
  button,
  buttonContainer,
  heading,
  paragraph,
} from "@/emails/components/styles";

/** By its person, by the undo of such a change, or by support for somebody who left an organisation. */
export type EmailReplacedKind = "changed" | "undone" | "by-support";

export interface EmailReplacedEmailProps {
  recipientName: string;
  /** Pre-formatted in the account's zone. */
  occurredAtText: string;
  kind: EmailReplacedKind;
  /** The page that undoes a change its person made; the other kinds offer no undo. */
  undoUrl: string;
  supportEmail: string;
}

const SUBJECT: Record<EmailReplacedKind, string> = {
  changed: "Your Familiarise email was changed",
  undone: "Your Familiarise email was changed back",
  "by-support": "A Familiarise account no longer uses this address",
};
export const emailReplacedSubject = (kind: EmailReplacedKind) => SUBJECT[kind];

const whatHappened = (kind: EmailReplacedKind, when: string) =>
  ({
    changed: `Your Familiarise account moved from this address to another one on ${when}. If that was you, there is nothing else to do.`,
    undone: `Your Familiarise account went back to its earlier address on ${when}, and every device was signed out. This address no longer signs in to it.`,
    "by-support": `Our support team moved the Familiarise account of this address to another address on ${when}, after checking who asked. This address no longer signs in to it. If this is wrong, write to support straight away.`,
  })[kind];

/** Tells an address that an account stopped using it. It never names the address that replaced it. */
export function EmailReplacedEmail({
  recipientName,
  occurredAtText,
  kind,
  undoUrl,
  supportEmail,
}: EmailReplacedEmailProps) {
  const subject = emailReplacedSubject(kind);
  return (
    <EmailLayout preview={subject} requiredNotice>
      <Text style={heading}>{subject}</Text>
      <Text style={paragraph}>Hi {recipientName},</Text>
      <Text style={paragraph}>{whatHappened(kind, occurredAtText)}</Text>
      {kind === "changed" ? (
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
