import * as React from "react";
import { Button, Section, Text } from "react-email";
import { EmailLayout } from "@/emails/components/EmailLayout";
import {
  button,
  buttonContainer,
  heading,
  paragraph,
} from "@/emails/components/styles";

export interface ClassDatesLowEmailProps {
  expertName: string;
  classes: { title: string; line: string; url: string }[];
  unsubscribeUrl?: string | null;
}

/** The host's reminder that sold classes are running out of dates. */
export default function ClassDatesLowEmail({
  expertName,
  classes,
  unsubscribeUrl,
}: ClassDatesLowEmailProps) {
  const title =
    classes.length === 1
      ? `${classes[0].title} needs more dates`
      : `${classes.length} of your classes need more dates`;
  return (
    <EmailLayout preview={title} unsubscribeUrl={unsubscribeUrl}>
      <Text style={heading}>{title}</Text>
      <Text style={paragraph}>Hi {expertName},</Text>
      <Text style={paragraph}>
        Your learners have paid for sessions that have no date yet. Any session
        still without a date when the class ends is refunded to them.
      </Text>
      {classes.map((c) => (
        <Section key={c.url} style={buttonContainer}>
          <Text style={paragraph}>{c.line}</Text>
          <Button style={button} href={c.url}>
            Add dates
          </Button>
        </Section>
      ))}
    </EmailLayout>
  );
}
