import * as React from "react";
import { Button, Section, Text } from "react-email";
import { EmailLayout } from "@/emails/components/EmailLayout";
import {
  button,
  buttonContainer,
  heading,
  paragraph,
} from "@/emails/components/styles";

export type ReferralBonusEmailKind =
  | "BONUS_EARNED"
  | "WELCOME_BONUS"
  | "CREDITS_APPLIED"
  | "PRACTICE_CREDIT_REMOVED"
  | "VOIDED"
  | "CREDIT_EXPIRING";

export interface ReferralBonusEmailProps {
  kind: ReferralBonusEmailKind;
  recipientName?: string;
  counterpartyName?: string;
  amountText: string;
  remainingText?: string;
  appointmentType?: string;
  /** The day the first of it ends, in the reader's own time zone. */
  expiresOn?: string;
  dashboardUrl: string;
  unsubscribeUrl?: string | null;
}

export function referralBonusSubject(
  args: Pick<
    ReferralBonusEmailProps,
    "kind" | "amountText" | "counterpartyName"
  >,
): string {
  switch (args.kind) {
    case "BONUS_EARNED":
      return `You earned ${args.amountText} in referral credits`;
    case "WELCOME_BONUS":
      return `Welcome discount: ${args.amountText} on an eligible first booking`;
    case "CREDITS_APPLIED":
      return `${args.amountText} referral credit applied to your booking`;
    case "PRACTICE_CREDIT_REMOVED":
      return `Your ${args.amountText} test referral credit was removed`;
    case "VOIDED":
      return `Your referral of ${args.counterpartyName ?? "a friend"} didn’t count`;
    case "CREDIT_EXPIRING":
      return `${args.amountText} of your referral credit ends soon`;
  }
}

export function ReferralBonusEmail({
  kind,
  recipientName = "there",
  counterpartyName,
  amountText,
  remainingText,
  appointmentType = "booking",
  expiresOn,
  dashboardUrl,
  unsubscribeUrl,
}: Readonly<ReferralBonusEmailProps>) {
  const subject = referralBonusSubject({ kind, amountText, counterpartyName });

  return (
    <EmailLayout preview={subject} unsubscribeUrl={unsubscribeUrl}>
      <Text style={heading}>{subject}</Text>
      <Text style={paragraph}>Hi {recipientName},</Text>

      {kind === "BONUS_EARNED" ? (
        <Text style={paragraph}>
          <strong>{counterpartyName ?? "Your invitee"}</strong> qualified
          through your referral link, and <strong>{amountText}</strong> in
          credits has been added to your balance.
        </Text>
      ) : null}

      {kind === "WELCOME_BONUS" ? (
        <Text style={paragraph}>
          Welcome to Familiarise! Through{" "}
          <strong>{counterpartyName ?? "your referrer"}</strong>, you may
          qualify for a discount of <strong>{amountText}</strong> on an eligible
          first booking. The exact discount and eligibility are shown at
          checkout.
        </Text>
      ) : null}

      {kind === "CREDITS_APPLIED" ? (
        <Text style={paragraph}>
          <strong>{amountText}</strong> in referral credits was applied to your{" "}
          {appointmentType}
          {remainingText ? (
            <>
              . Remaining referral balance: <strong>{remainingText}</strong>
            </>
          ) : null}
          .
        </Text>
      ) : null}

      {kind === "PRACTICE_CREDIT_REMOVED" ? (
        <Text style={paragraph}>
          Your <strong>{amountText}</strong> referral credit came from a test
          purchase, so it was removed when we opened for real payments. Credit
          from a real purchase stays yours.
        </Text>
      ) : null}

      {kind === "VOIDED" ? (
        <Text style={paragraph}>
          We checked your referral of{" "}
          <strong>{counterpartyName ?? "a friend"}</strong>, and it didn’t meet
          the referral rules, so it earns no credit. Your other referrals and
          credit stay as they are. If this looks wrong, reply to us through
          Help.
        </Text>
      ) : null}

      {kind === "CREDIT_EXPIRING" ? (
        <Text style={paragraph}>
          <strong>{amountText}</strong> of your referral credit ends in the next
          weeks, the first of it on <strong>{expiresOn}</strong>. It comes off
          at checkout when you book before then.
        </Text>
      ) : null}

      <Section style={buttonContainer}>
        <Button style={button} href={dashboardUrl}>
          Open dashboard
        </Button>
      </Section>
    </EmailLayout>
  );
}

export default ReferralBonusEmail;
