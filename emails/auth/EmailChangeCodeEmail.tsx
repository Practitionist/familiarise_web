import * as React from "react";
import { Text } from "react-email";
import { EmailLayout } from "@/emails/components/EmailLayout";
import { heading, paragraph } from "@/emails/components/styles";

interface EmailChangeCodeEmailProps {
  code: string;
  expiresInMinutes: number;
}

const codeStyle = {
  fontSize: "32px",
  fontWeight: "bold",
  letterSpacing: "8px",
  color: "#000",
  textAlign: "center" as const,
  margin: "30px 0",
  fontFamily: "ui-monospace, SFMono-Regular, Menlo, monospace",
};

/** The code that proves the new address of an account. */
export const EmailChangeCodeEmail = ({
  code,
  expiresInMinutes,
}: EmailChangeCodeEmailProps) => (
  <EmailLayout
    preview="Confirm your new Familiarise email"
    requiredNotice
    showSupport
  >
    <Text style={heading}>Confirm your new email</Text>
    <Text style={paragraph}>Hi there,</Text>
    <Text style={paragraph}>
      Someone asked to use this address for their Familiarise account. If it was
      you, enter this code in your account settings:
    </Text>
    <Text style={codeStyle}>{code}</Text>
    <Text style={paragraph}>
      The code expires in {expiresInMinutes} minutes. Never share it with
      anyone; Familiarise will never ask you for it.
    </Text>
    <Text style={paragraph}>
      <strong>If it was not you</strong>, ignore this email and nothing will
      happen.
    </Text>
  </EmailLayout>
);
