import * as React from "react";
import { Button, Section, Text } from "react-email";
import { EmailLayout } from "@/emails/components/EmailLayout";
import {
  button,
  buttonContainer,
  heading,
  paragraph,
} from "@/emails/components/styles";

interface TwoFactorRecoveryEmailProps {
  name: string;
  recoveryLink: string;
}

/** An administrator's one-time link that removes their second factor. */
export const TwoFactorRecoveryEmail = ({
  name,
  recoveryLink,
}: TwoFactorRecoveryEmailProps) => (
  <EmailLayout
    preview="Reset your Familiarise two-factor sign-in"
    requiredNotice
    showSupport
  >
    <Text style={heading}>Reset your two-factor sign-in</Text>
    <Text style={paragraph}>Hi {name},</Text>
    <Text style={paragraph}>
      Someone signed in to your account with the right password and asked to
      reset two-factor sign-in. If it was you, open this link within 15 minutes.
      It works once.
    </Text>
    <Section style={buttonContainer}>
      <Button style={button} href={recoveryLink}>
        Reset two-factor sign-in
      </Button>
    </Section>
    <Text style={paragraph}>
      Resetting removes your authenticator, backup codes and passkeys and signs
      you out everywhere. You then sign in with your password and set up a new
      authenticator.
    </Text>
    <Text style={paragraph}>
      <strong>If it was not you</strong>, do not open the link: change your
      password now and tell the team, because someone else knows your password.
    </Text>
  </EmailLayout>
);
