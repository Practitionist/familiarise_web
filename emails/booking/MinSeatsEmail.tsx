import * as React from "react";
import { Button, Section, Text } from "react-email";
import { EmailLayout } from "@/emails/components/EmailLayout";
import {
  button,
  buttonContainer,
  heading,
  paragraph,
} from "@/emails/components/styles";

export interface MinSeatsEmailProps {
  expertName: string;
  subject: string;
  summary: string;
  url: string;
  unsubscribeUrl?: string | null;
}

/** Asks the host whether an event below their own minimum should run. */
export default function MinSeatsEmail({
  expertName,
  subject,
  summary,
  url,
  unsubscribeUrl,
}: MinSeatsEmailProps) {
  return (
    <EmailLayout preview={subject} unsubscribeUrl={unsubscribeUrl}>
      <Text style={heading}>{subject}</Text>
      <Text style={paragraph}>Hi {expertName},</Text>
      <Text style={paragraph}>{summary}</Text>
      <Section style={buttonContainer}>
        <Button style={button} href={url}>
          Decide now
        </Button>
      </Section>
    </EmailLayout>
  );
}
