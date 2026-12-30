import * as React from "react";
import { Button, Section, Text } from "react-email";
import { EmailLayout } from "@/emails/components/EmailLayout";
import {
  button,
  buttonContainer,
  heading,
  paragraph,
} from "@/emails/components/styles";

/** The one-time link that gives an account its earlier address back. */
export const EmailChangeUndoEmail = ({ undoLink }: { undoLink: string }) => (
  <EmailLayout
    preview="Undo the change of your Familiarise email"
    requiredNotice
    showSupport
  >
    <Text style={heading}>Undo the change of your email</Text>
    <Text style={paragraph}>Hi there,</Text>
    <Text style={paragraph}>
      You asked to undo the change of your Familiarise account&apos;s email.
      This link works once, until 7 days after the change.
    </Text>
    <Section style={buttonContainer}>
      <Button style={button} href={undoLink}>
        Undo the change
      </Button>
    </Section>
    <Text style={paragraph}>
      Undoing makes this address the account&apos;s email again, signs out every
      device and removes the password and every connected sign-in. You then
      choose a new password.
    </Text>
    <Text style={paragraph}>
      <strong>If you did not ask for this</strong>, do not open the link.
      Nothing changes without it.
    </Text>
  </EmailLayout>
);
