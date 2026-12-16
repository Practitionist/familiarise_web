import * as React from "react";
import { Button, Link, Section, Text } from "react-email";
import { EmailLayout } from "@/emails/components/EmailLayout";
import {
  button,
  buttonContainer,
  heading,
  link,
  paragraph,
} from "@/emails/components/styles";

export interface RefundProcessedEmailProps {
  recipientName: string;
  /** Already formatted, e.g. "₹1,200.00". */
  amountText: string;
  planTitle?: string;
  /** The Sec 34 credit note the refund cascade minted, when one is in scope. */
  creditNoteNumber?: string;
  /** The money went back to the organisation that paid, not to the member. */
  toOrganisationBalance?: boolean;
  refundPolicyUrl: string;
  dashboardUrl: string;
  unsubscribeUrl?: string | null;
}

// #1653 — REFUND_PROCESSED. The 5–7 working days line matches the in-app copy.
export const RefundProcessedEmail = ({
  recipientName,
  amountText,
  planTitle,
  creditNoteNumber,
  toOrganisationBalance,
  refundPolicyUrl,
  dashboardUrl,
  unsubscribeUrl,
}: RefundProcessedEmailProps) => {
  const forPlan = planTitle ? (
    <>
      {" "}
      for <strong>{planTitle}</strong>
    </>
  ) : null;
  const title = toOrganisationBalance
    ? `${amountText} went back to your organisation's balance`
    : `Your refund of ${amountText} is on its way`;
  return (
    <EmailLayout preview={title} unsubscribeUrl={unsubscribeUrl} showSupport>
      <Text style={heading}>
        {toOrganisationBalance
          ? "Your organisation's payment was returned"
          : "Your refund is on its way"}
      </Text>
      <Text style={paragraph}>Hi {recipientName},</Text>
      {toOrganisationBalance ? (
        <Text style={paragraph}>
          <strong>{amountText}</strong>
          {forPlan} went back to your organisation&apos;s balance. You were not
          charged, so nothing will reach your bank account.
        </Text>
      ) : (
        <Text style={paragraph}>
          We have refunded <strong>{amountText}</strong>
          {forPlan}. Banks typically post refunds within 5–7 working days, so it
          may take a little while to show on your statement.
        </Text>
      )}
      {creditNoteNumber ? (
        <Text style={paragraph}>
          Credit note reference: <strong>{creditNoteNumber}</strong>. Keep this
          for your records.
        </Text>
      ) : null}
      <Section style={buttonContainer}>
        <Button style={button} href={dashboardUrl}>
          View receipt
        </Button>
      </Section>
      <Text style={paragraph}>
        You can read how refunds work in our{" "}
        <Link href={refundPolicyUrl} style={link}>
          refund policy
        </Link>
        .
      </Text>
    </EmailLayout>
  );
};

export default RefundProcessedEmail;
