import * as React from "react";
import { Button, Hr, Section, Text } from "react-email";
import { EmailLayout } from "@/emails/components/EmailLayout";
import {
  button,
  buttonContainer,
  divider,
  heading,
  paragraph,
} from "@/emails/components/styles";

export interface LargeActionLine {
  id: string;
  /** India time of day. */
  time: string;
  label: string;
  amount: string;
  /** The operator's name and role. */
  operator: string;
  target: string;
  reason: string;
  /** What a gateway door recorded (SUCCEEDED, FAILED, REQUESTED); null for a door that records none. */
  status: string | null;
}

export interface LargeActionDigestEmailProps {
  recipientName: string;
  /** The IST day, `YYYY-MM-DD`. */
  dayKey: string;
  /** Which actions the list holds, in words, with their thresholds. */
  scope: string;
  lines: LargeActionLine[];
  /** The day held more ops-log rows than one digest reads. */
  truncated: boolean;
  auditUrl: string;
}

/** The daily list of large money actions from the ops log, for the admins. */
export default function LargeActionDigestEmail({
  recipientName,
  dayKey,
  scope,
  lines,
  truncated,
  auditUrl,
}: LargeActionDigestEmailProps) {
  const title = `${lines.length} large money ${lines.length === 1 ? "action" : "actions"} on ${dayKey}`;
  return (
    <EmailLayout preview={title} requiredNotice>
      <Text style={heading}>{title}</Text>
      <Text style={paragraph}>Hi {recipientName},</Text>
      <Text style={paragraph}>
        {scope}, recorded in the audit log on {dayKey} (India time).
      </Text>
      {lines.map((line) => (
        <Section key={line.id}>
          <Hr style={divider} />
          <Text style={paragraph}>
            <strong>
              {line.amount} · {line.label}
            </strong>
            {line.status ? ` (${line.status})` : null}
            <br />
            {line.time} by {line.operator}
            <br />
            {line.target}
            <br />
            Reason: {line.reason}
          </Text>
        </Section>
      ))}
      {truncated && (
        <Text style={paragraph}>
          The day has more audit rows than one digest reads; the audit log has
          the rest.
        </Text>
      )}
      <Section style={buttonContainer}>
        <Button style={button} href={auditUrl}>
          Open the audit log for {dayKey}
        </Button>
      </Section>
    </EmailLayout>
  );
}
