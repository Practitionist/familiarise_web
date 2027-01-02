import * as React from "react";
import { Button, Section, Text } from "react-email";
import { EmailLayout } from "@/emails/components/EmailLayout";
import {
  button,
  buttonContainer,
  heading,
  paragraph,
} from "@/emails/components/styles";

export interface RefundFailedEmailProps {
  recipientName: string;
  /** Already formatted, e.g. "₹1,200.00". */
  amountText: string;
  /** The support mailbox; the CTA is a mailto: to it (#1649). */
  supportEmail: string;
  unsubscribeUrl?: string | null;
}

// The CTA is the only inbox that can receive mail on the domain.
export const RefundFailedEmail = ({
  recipientName,
  amountText,
  supportEmail,
  unsubscribeUrl,
}: RefundFailedEmailProps) => (
  <EmailLayout
    preview="We couldn't complete your refund"
    unsubscribeUrl={unsubscribeUrl}
    showSupport
  >
    <Text style={heading}>We couldn&apos;t complete your refund</Text>
    <Text style={paragraph}>Hi {recipientName},</Text>
    <Text style={paragraph}>
      We could not send your refund of <strong>{amountText}</strong> back to the
      card or UPI you paid with. Our team has it now, and the money is still
      yours.
    </Text>
    <Text style={paragraph}>
      If it can&apos;t go back there, we will ask you for a bank account or UPI
      ID in your own name, and pay it within 5 working days of your answer. We
      never ask for your PIN, a one-time code or your card number.
    </Text>
    <Section style={buttonContainer}>
      <Button style={button} href={`mailto:${supportEmail}`}>
        Contact support
      </Button>
    </Section>
  </EmailLayout>
);

export default RefundFailedEmail;
