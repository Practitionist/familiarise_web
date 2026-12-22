import * as React from "react";
import type { ReactNode } from "react";
import { Button, Link, Section, Text } from "react-email";
import { EmailLayout } from "@/emails/components/EmailLayout";
import {
  button,
  buttonContainer,
  heading,
  link,
  paragraph,
} from "@/emails/components/styles";

/** Where a processed refund went: a bank or card, the paying organisation's balance, or the learner's credits. */
export type RefundReturnedTo = "BANK" | "ORGANISATION" | "CREDITS";

/** The receipt's subject and preview, by where the money went. */
export const REFUND_TITLE: Record<
  RefundReturnedTo,
  (amount: string) => string
> = {
  BANK: (amount) => `Your refund of ${amount} is on its way`,
  ORGANISATION: (amount) =>
    `${amount} went back to your organisation's balance`,
  CREDITS: (amount) => `${amount} in credits is back on your account`,
};

const HEADING: Record<RefundReturnedTo, string> = {
  BANK: "Your refund is on its way",
  ORGANISATION: "Your organisation's payment was returned",
  CREDITS: "Your credits have been restored",
};

const BODY: Record<
  RefundReturnedTo,
  (amount: ReactNode, forPlan: ReactNode) => ReactNode
> = {
  BANK: (amount, forPlan) => (
    <>
      We have refunded {amount}
      {forPlan}. Banks typically post refunds within 5–7 working days, so it may
      take a little while to show on your statement.
    </>
  ),
  ORGANISATION: (amount, forPlan) => (
    <>
      {amount}
      {forPlan} went back to your organisation&apos;s balance. You were not
      charged, so nothing will reach your bank account.
    </>
  ),
  CREDITS: (amount, forPlan) => (
    <>
      The credits you used{forPlan}, worth {amount}, have been returned to your
      account. They are ready to use on your next booking.
    </>
  ),
};

export interface RefundProcessedEmailProps {
  recipientName: string;
  /** Already formatted, e.g. "₹1,200.00". */
  amountText: string;
  planTitle?: string;
  /** The Sec 34 credit note the refund cascade minted, when one is in scope. */
  creditNoteNumber?: string;
  returnedTo?: RefundReturnedTo;
  /** What the refund covers, when its cause needs saying. */
  note?: string;
  refundPolicyUrl: string;
  dashboardUrl: string;
  unsubscribeUrl?: string | null;
}

// REFUND_PROCESSED. The bank line matches the in-app copy.
export const RefundProcessedEmail = ({
  recipientName,
  amountText,
  planTitle,
  creditNoteNumber,
  returnedTo = "BANK",
  note,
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
  return (
    <EmailLayout
      preview={REFUND_TITLE[returnedTo](amountText)}
      unsubscribeUrl={unsubscribeUrl}
      showSupport
    >
      <Text style={heading}>{HEADING[returnedTo]}</Text>
      <Text style={paragraph}>Hi {recipientName},</Text>
      <Text style={paragraph}>
        {BODY[returnedTo](<strong>{amountText}</strong>, forPlan)}
      </Text>
      {note ? <Text style={paragraph}>{note}</Text> : null}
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
